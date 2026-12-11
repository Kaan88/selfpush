import { Api } from "./api.ts";
import { b64decode, b64urlEncode, decryptPushAny, keyFromB64, keyId, sealPayload, type FileMeta, type Payload } from "./crypto.ts";
import { getHistory, getSettings, mutateHistory, type HistoryItem, type Push, type Settings } from "./store.ts";
import { UploadError, uploadFile, type UploadState } from "./files.ts";
import { ext } from "./platform.ts";
import { keyring } from "./rotation.ts";
import { makeThumb } from "./thumbs.ts";

export function toItem(push: Push, myId: string | undefined, payload?: Payload, error?: string, kid?: string): HistoryItem {
  const item: HistoryItem = { id: push.id, created: push.created, sender: push.sender, target: push.target, fileId: push.file_id, mine: push.sender === myId, payload, error };
  if (kid) item.keyId = kid;
  return item;
}

async function ready() {
  const s = await getSettings();
  if (!s.relay || !s.token || !s.key) throw new Error("Set up selfpush first (options page).");
  return { s: s as Settings & { key: string }, api: Api.from(s) };
}

/** Seals with `keyB64` (default: the current key). A file push must use the key its file was encrypted with. */
export async function sendPayload(payload: Payload, target: string | null, fileId?: string, keyB64?: string): Promise<Push> {
  const { s, api } = await ready();
  const key = keyB64 ?? s.key;
  const push = await api.createPush(await sealPayload(await keyFromB64(key), payload), target, fileId);
  const item = toItem(push, s.deviceId, payload, undefined, await keyId(b64decode(key)));
  await mutateHistory((h) => h.some((x) => x.id === push.id) ? h : [item, ...h]);
  return push;
}

/**
 * Tries again to open history items no key could open, after a new key arrived. Updates history and returns the
 * items that open now (`notify`: the push would have been notified when it came) and how many still don't.
 */
export async function retryUndecrypted(): Promise<{ opened: HistoryItem[]; notify: HistoryItem[]; left: number }> {
  const none = { opened: [], notify: [], left: 0 };
  const s = await getSettings();
  if (!s.relay || !s.token || !s.key) return none;
  const failed = (await getHistory()).filter((h) => h.error === "decrypt");
  if (!failed.length) return none;
  const api = Api.from(s);
  const keys = keyring(s);
  const opened = new Map<string, HistoryItem>();
  const gone = new Set<string>();
  for (const it of failed) {
    let push: Push;
    try { push = await api.push(it.id); } catch (e) {
      if ((e as { status?: number }).status === 404) gone.add(it.id); // deleted or expired
      else if ((e as { status?: number }).status === 401) break;
      continue;
    }
    try {
      const { payload, key } = await decryptPushAny(keys, push);
      opened.set(it.id, toItem(push, s.deviceId, payload, undefined, await keyId(b64decode(key))));
    } catch { /* still no key for it */ }
  }
  if (opened.size || gone.size) {
    await mutateHistory((h) => h.filter((x) => !gone.has(x.id)).map((x) => (x.error === "decrypt" && opened.get(x.id)) || x));
  }
  const list = [...opened.values()];
  return {
    opened: list,
    notify: list.filter((x) => !x.mine && failed.find((f) => f.id === x.id)?.notify),
    left: failed.length - opened.size - gone.size,
  };
}

/** An upload that stopped before its push was sent; picking the same file again resumes it. */
export interface PendingUpload extends UploadState {
  name: string; size: number; lastModified: number; path?: string; created: number;
  keyId?: string; // the key its parts are encrypted with; a resume under another key starts over
}
/**
 * Several files sent together that stopped part way: sending the same files to the same target again reuses the
 * group and skips the files already pushed. `files` are the files' fingerprints by group index.
 */
export interface PendingSend { group: string; target: string | null; files: string[]; done: number[]; created: number }
/** The relay deletes unfinished uploads after 24 hours; give up a little before that. */
const PENDING_MAX_AGE = 20 * 3600 * 1000;

export async function getPendingUploads(): Promise<PendingUpload[]> {
  const list = ((await ext.storage.local.get("uploads")).uploads as PendingUpload[] | undefined) ?? [];
  return list.filter((u) => Date.now() - u.created < PENDING_MAX_AGE);
}
async function setPendingUploads(fn: (l: PendingUpload[]) => PendingUpload[]) {
  await ext.storage.local.set({ uploads: fn(await getPendingUploads()) });
}
async function getPendingSends(): Promise<PendingSend[]> {
  const list = ((await ext.storage.local.get("sends")).sends as PendingSend[] | undefined) ?? [];
  return list.filter((u) => Date.now() - u.created < PENDING_MAX_AGE);
}
async function setPendingSends(fn: (l: PendingSend[]) => PendingSend[]) {
  await ext.storage.local.set({ sends: fn(await getPendingSends()) });
}
const sameFile = (u: PendingUpload, f: File, path?: string) =>
  u.name === f.name && u.size === f.size && u.lastModified === f.lastModified && (u.path ?? "") === (path ?? "");
const fingerprint = ({ file, path }: Outgoing) => JSON.stringify([path ?? "", file.name, file.size, file.lastModified]);

/** For each file, its group index in the stopped send `rec` (any order); undefined if they aren't its files. */
export function matchSend(rec: PendingSend, prints: string[]): number[] | undefined {
  if (rec.files.length !== prints.length) return undefined;
  const free = new Map<string, number[]>();
  rec.files.forEach((f, i) => free.set(f, [...(free.get(f) ?? []), i]));
  const out: number[] = [];
  for (const f of prints) {
    const i = free.get(f)?.shift();
    if (i === undefined) return undefined;
    out.push(i);
  }
  return out;
}

/** Drops an unfinished upload, on the relay too. */
export async function discardUpload(u: PendingUpload): Promise<void> {
  const { api } = await ready();
  await api.abortFile(u.fileId).catch(() => {});
  await setPendingUploads((l) => l.filter((x) => x.fileId !== u.fileId));
}

export interface Outgoing { file: File; path?: string }
export interface Progress { index: number; count: number; name: string; sent: number; total: number; resumed: boolean }

/**
 * Sends files one push each; several files share a group. An upload that stops is kept and resumes when the
 * same file is sent again; sending the same files again also skips those already pushed.
 */
export async function sendFiles(files: Outgoing[], target: string | null, onProgress?: (p: Progress) => void): Promise<Push[]> {
  const { api } = await ready();
  let group: string | undefined;
  let indexes = files.map((_, i) => i);
  let done = new Set<number>();
  if (files.length > 1) {
    const prints = files.map(fingerprint);
    const sends = await getPendingSends();
    const prev = sends.map((r) => ({ r, m: r.target === target ? matchSend(r, prints) : undefined })).find((x) => x.m);
    if (prev) {
      group = prev.r.group;
      indexes = prev.m!;
      done = new Set(prev.r.done);
    } else {
      group = b64urlEncode(crypto.getRandomValues(new Uint8Array(9)));
      const rec: PendingSend = { group, target, files: prints, done: [], created: Date.now() };
      await setPendingSends((l) => [rec, ...l]);
    }
  }
  const pushes: Push[] = [];
  for (const [pos, { file, path }] of files.entries()) {
    const index = indexes[pos];
    if (done.has(index)) continue;
    // Read per file: after a key change the next files use the new key.
    const { s } = await ready();
    const kid = await keyId(b64decode(s.key));
    const key = await keyFromB64(s.key);
    const thumb = makeThumb(file);
    let pending = (await getPendingUploads()).find((u) => sameFile(u, file, path));
    if (pending && pending.keyId !== kid) {
      // Its parts are encrypted with another key: mixing keys would corrupt the file, so start over.
      await api.abortFile(pending.fileId).catch(() => {});
      await setPendingUploads((l) => l.filter((x) => x.fileId !== pending!.fileId));
      pending = undefined;
    }
    const progress = (sent: number, total: number) => onProgress?.({ index: pos, count: files.length, name: path ?? file.name, sent, total, resumed: !!pending });
    const keep = async (state: UploadState) => {
      const rec: PendingUpload = { ...state, name: file.name, size: file.size, lastModified: file.lastModified, path, created: Date.now(), keyId: kid };
      await setPendingUploads((l) => [rec, ...l.filter((x) => !sameFile(x, file, path))]);
    };
    let up: Awaited<ReturnType<typeof uploadFile>>;
    try {
      up = await uploadFile(api, key, file, progress, pending, keep);
    } catch (e) {
      if (!pending || e instanceof UploadError) throw e;
      // The relay no longer has it (expired or deleted): start over.
      await setPendingUploads((l) => l.filter((x) => x.fileId !== pending!.fileId));
      up = await uploadFile(api, key, file, progress, undefined, keep);
    }
    const meta: FileMeta = { ...up.meta };
    const t = await thumb;
    if (t) meta.thumb = t;
    if (path) meta.path = path;
    if (group) meta.group = { id: group, index, count: files.length };
    pushes.push(await sendPayload({ v: 1, type: "file", file: meta }, target, up.fileId, s.key));
    await setPendingUploads((l) => l.filter((x) => x.fileId !== up.fileId));
    if (group) await setPendingSends((l) => l.map((r) => r.group === group ? { ...r, done: [...r.done, index], created: Date.now() } : r));
  }
  if (group) await setPendingSends((l) => l.filter((r) => r.group !== group));
  return pushes;
}

export async function sendFile(file: File, target: string | null, onProgress?: (sent: number, total: number) => void): Promise<Push> {
  const [push] = await sendFiles([{ file }], target, onProgress && ((p) => onProgress(p.sent, p.total)));
  return push;
}

export function describe(p: Payload | undefined): { title: string; text: string } {
  if (!p) return { title: "Undecryptable push", text: "Wrong key? Re-pair this browser." };
  switch (p.type) {
    case "note": return { title: p.title || "Note", text: p.body };
    case "link": return { title: p.title || "Link", text: p.url };
    case "file": return { title: p.title || "File", text: `${p.file.path ?? p.file.name} (${formatSize(p.file.size)})` };
  }
}

export function formatSize(n: number): string {
  if (n < 1024) return `${n} B`;
  const u = ["KB", "MB", "GB"];
  let v = n / 1024, i = 0;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(v < 10 ? 1 : 0)} ${u[i]}`;
}

// Messages between extension contexts.
export type Msg =
  | { to: "bg"; type: "connect"; initial?: boolean }
  | { to: "bg"; type: "open"; id: string }        // act on a history item: copy / open / download
  | { to: "bg"; type: "send"; payload: Payload; target: string | null }
  | { to: "bg"; type: "roll"; exclude?: string[] } // roll a new key (in the background, one key task at a time)
  | { to: "offscreen"; type: "copy"; text: string }
  | { to: "offscreen"; type: "decrypt"; relay: string; token: string; key: string; fileId: string; meta: import("./crypto.ts").FileMeta }
  | { to: "offscreen"; type: "revoke"; url: string };
