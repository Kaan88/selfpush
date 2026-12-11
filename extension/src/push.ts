import { Api } from "./api.ts";
import { b64urlEncode, keyFromB64, sealPayload, type FileMeta, type Payload } from "./crypto.ts";
import { getSettings, mutateHistory, type HistoryItem, type Push } from "./store.ts";
import { UploadError, uploadFile, type UploadState } from "./files.ts";
import { ext } from "./platform.ts";
import { makeThumb } from "./thumbs.ts";

export function toItem(push: Push, myId: string | undefined, payload?: Payload, error?: string): HistoryItem {
  return { id: push.id, created: push.created, sender: push.sender, target: push.target, fileId: push.file_id, mine: push.sender === myId, payload, error };
}

async function ready() {
  const s = await getSettings();
  if (!s.relay || !s.token || !s.key) throw new Error("Set up selfpush first (options page).");
  return { s, api: Api.from(s), key: await keyFromB64(s.key) };
}

export async function sendPayload(payload: Payload, target: string | null, fileId?: string): Promise<Push> {
  const { s, api, key } = await ready();
  const push = await api.createPush(await sealPayload(key, payload), target, fileId);
  await mutateHistory((h) => h.some((x) => x.id === push.id) ? h : [toItem(push, s.deviceId, payload), ...h]);
  return push;
}

/** An upload that stopped before its push was sent; picking the same file again resumes it. */
export interface PendingUpload extends UploadState {
  name: string; size: number; lastModified: number; path?: string; created: number;
}
/** The relay deletes unfinished uploads after 24 hours; give up a little before that. */
const PENDING_MAX_AGE = 20 * 3600 * 1000;

export async function getPendingUploads(): Promise<PendingUpload[]> {
  const list = ((await ext.storage.local.get("uploads")).uploads as PendingUpload[] | undefined) ?? [];
  return list.filter((u) => Date.now() - u.created < PENDING_MAX_AGE);
}
async function setPendingUploads(fn: (l: PendingUpload[]) => PendingUpload[]) {
  await ext.storage.local.set({ uploads: fn(await getPendingUploads()) });
}
const sameFile = (u: PendingUpload, f: File, path?: string) =>
  u.name === f.name && u.size === f.size && u.lastModified === f.lastModified && (u.path ?? "") === (path ?? "");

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
 * same file is sent again.
 */
export async function sendFiles(files: Outgoing[], target: string | null, onProgress?: (p: Progress) => void): Promise<Push[]> {
  const { api, key } = await ready();
  const group = files.length > 1 ? b64urlEncode(crypto.getRandomValues(new Uint8Array(9))) : undefined;
  const pushes: Push[] = [];
  for (const [index, { file, path }] of files.entries()) {
    const thumb = makeThumb(file);
    const pending = (await getPendingUploads()).find((u) => sameFile(u, file, path));
    const progress = (sent: number, total: number) => onProgress?.({ index, count: files.length, name: path ?? file.name, sent, total, resumed: !!pending });
    const keep = async (state: UploadState) => {
      const rec: PendingUpload = { ...state, name: file.name, size: file.size, lastModified: file.lastModified, path, created: Date.now() };
      await setPendingUploads((l) => [rec, ...l.filter((x) => !sameFile(x, file, path))]);
    };
    let up: Awaited<ReturnType<typeof uploadFile>>;
    try {
      up = await uploadFile(api, key, file, progress, pending, keep);
    } catch (e) {
      if (!pending || e instanceof UploadError) throw e;
      // The relay no longer has it (expired or deleted): start over.
      await setPendingUploads((l) => l.filter((x) => x.fileId !== pending.fileId));
      up = await uploadFile(api, key, file, progress, undefined, keep);
    }
    const meta: FileMeta = { ...up.meta };
    const t = await thumb;
    if (t) meta.thumb = t;
    if (path) meta.path = path;
    if (group) meta.group = { id: group, index, count: files.length };
    pushes.push(await sendPayload({ v: 1, type: "file", file: meta }, target, up.fileId));
    await setPendingUploads((l) => l.filter((x) => x.fileId !== up.fileId));
  }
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
  | { to: "offscreen"; type: "copy"; text: string }
  | { to: "offscreen"; type: "decrypt"; relay: string; token: string; key: string; fileId: string; meta: import("./crypto.ts").FileMeta }
  | { to: "offscreen"; type: "revoke"; url: string };
