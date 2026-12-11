import { Api } from "./api.ts";
import { keyFromB64, sealPayload, type Payload } from "./crypto.ts";
import { getSettings, mutateHistory, type HistoryItem, type Push } from "./store.ts";
import { uploadFile } from "./files.ts";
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

export async function sendFile(file: File, target: string | null, onProgress?: (sent: number, total: number) => void): Promise<Push> {
  const { api, key } = await ready();
  const thumb = makeThumb(file);
  const { fileId, meta } = await uploadFile(api, key, file, onProgress);
  const t = await thumb;
  return sendPayload({ v: 1, type: "file", file: t ? { ...meta, thumb: t } : meta }, target, fileId);
}

export function describe(p: Payload | undefined): { title: string; text: string } {
  if (!p) return { title: "Undecryptable push", text: "Wrong key? Re-pair this browser." };
  switch (p.type) {
    case "note": return { title: p.title || "Note", text: p.body };
    case "link": return { title: p.title || "Link", text: p.url };
    case "file": return { title: p.title || "File", text: `${p.file.name} (${formatSize(p.file.size)})` };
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
