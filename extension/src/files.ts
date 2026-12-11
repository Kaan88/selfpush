// Chunked encrypted file upload/download (docs/protocol.md §2, §4).
import { CHUNK_SIZE, TAG_LEN, b64decode, b64encode, chunkCount, openChunk, sealChunk, type FileMeta } from "../../spec/crypto.ts";
import type { Api } from "./api.ts";

type FileApi = Pick<Api, "createFile" | "putPart" | "completeFile" | "fileParts">;

export const MAX_IN_FLIGHT = 3;
export const RETRIES = 3;
/** A dropped connection is retried longer (about 5 minutes) before the upload is kept for later. */
export const NETWORK_RETRIES = 12;

export function cipherSize(size: number, chunkSize = CHUNK_SIZE): number {
  return size + TAG_LEN * chunkCount(size, chunkSize);
}

/** Where an interrupted upload stands, so it can be resumed later (docs/protocol.md §2). */
export interface UploadState { fileId: string; noncePrefix: string }

/** An upload that stopped; `state` resumes it. */
export class UploadError extends Error {
  state: UploadState;
  constructor(state: UploadState, cause: unknown) {
    super((cause as Error)?.message ?? String(cause), { cause });
    this.state = state;
  }
}

const isNetworkError = (e: unknown) => e instanceof TypeError || (e as { status?: number }).status === undefined;

/** Waits until the browser says it's online again (or `ms` passes). */
function online(ms: number): Promise<void> {
  if (typeof navigator === "undefined" || navigator.onLine !== false) return new Promise((r) => setTimeout(r, ms));
  return new Promise((r) => {
    const done = () => { removeEventListener("online", done); clearTimeout(t); r(); };
    const t = setTimeout(done, Math.max(ms, 30_000));
    addEventListener("online", done);
  });
}

/**
 * Encrypts and uploads `file`; returns the fileId and the metadata for the envelope. With `resume`, asks the
 * relay which parts it has and sends only the rest. On failure the upload is kept and an UploadError says how
 * to resume it; network drops are waited out a few times first.
 */
export async function uploadFile(
  api: FileApi, key: CryptoKey, file: Blob & { name?: string },
  onProgress?: (sent: number, total: number) => void,
  resume?: UploadState,
  onState?: (state: UploadState) => Promise<void>,
): Promise<{ fileId: string; meta: FileMeta }> {
  const size = file.size;
  const n = chunkCount(size);
  const total = cipherSize(size);
  let noncePrefix: Uint8Array, fileId: string;
  let have = new Set<number>(), completed = false;
  if (resume) {
    const st = await api.fileParts(resume.fileId);
    if (st.size !== total) throw new Error("The unfinished upload doesn't match this file.");
    ({ fileId } = resume);
    noncePrefix = b64decode(resume.noncePrefix);
    have = new Set(st.parts);
    completed = st.completed;
  } else {
    noncePrefix = crypto.getRandomValues(new Uint8Array(8));
    ({ fileId } = await api.createFile(total));
  }
  const state: UploadState = { fileId, noncePrefix: b64encode(noncePrefix) };
  if (!resume) await onState?.(state); // kept before the first part, so even a closed popup can resume
  const partLen = (i: number) => (i < n - 1 ? CHUNK_SIZE : size - (n - 1) * CHUNK_SIZE) + TAG_LEN;
  let sent = completed ? total : [...have].reduce((s, p) => s + (p >= 1 && p <= n ? partLen(p - 1) : 0), 0);
  onProgress?.(sent, total);

  const todo = completed ? [] : Array.from({ length: n }, (_, i) => i).filter((i) => !have.has(i + 1));
  let next = 0;
  let failed: unknown;
  const worker = async () => {
    while (failed === undefined && next < todo.length) {
      const i = todo[next++]; // parts are claimed in order
      const start = i * CHUNK_SIZE;
      const plain = new Uint8Array(await file.slice(start, Math.min(size, start + CHUNK_SIZE)).arrayBuffer());
      const ct = await sealChunk(key, noncePrefix, i, i === n - 1, plain);
      for (let attempt = 0; ; attempt++) {
        try {
          await api.putPart(fileId, i + 1, ct);
          break;
        } catch (e) {
          const network = isNetworkError(e);
          if ((e as { status?: number }).status === 401 || attempt >= (network ? NETWORK_RETRIES : RETRIES)) { failed = e; return; }
          await online(Math.min(30_000, 1000 * 2 ** attempt));
        }
      }
      sent += ct.length;
      onProgress?.(sent, total);
    }
  };
  await Promise.all(Array.from({ length: Math.min(MAX_IN_FLIGHT, todo.length) }, worker));
  if (failed !== undefined) throw new UploadError(state, failed);
  if (!completed) {
    try { await api.completeFile(fileId); } catch (e) { throw new UploadError(state, e); }
  }
  return {
    fileId,
    meta: {
      name: file.name || "file",
      mime: file.type || "application/octet-stream",
      size,
      chunkSize: CHUNK_SIZE,
      noncePrefix: state.noncePrefix,
    },
  };
}

/** Streams the ciphertext and decrypts chunk by chunk; returns the plaintext as a Blob. */
export async function downloadFile(api: Api, key: CryptoKey, fileId: string, meta: FileMeta): Promise<Blob> {
  const res = await api.getFile(fileId);
  if (!res.body) throw new Error("empty response");
  return decryptStream(res.body, key, meta);
}

export async function decryptStream(body: ReadableStream<Uint8Array>, key: CryptoKey, meta: FileMeta): Promise<Blob> {
  const cs = meta.chunkSize;
  if (!Number.isInteger(cs) || cs <= 0 || !Number.isInteger(meta.size) || meta.size < 0) throw new Error("bad file metadata");
  const prefix = b64decode(meta.noncePrefix);
  const n = chunkCount(meta.size, cs);
  const ctLen = (i: number) => (i < n - 1 ? cs : meta.size - (n - 1) * cs) + TAG_LEN;
  const parts: BlobPart[] = [];
  const reader = body.getReader();
  let i = 0;
  let buf = new Uint8Array(ctLen(0));
  let fill = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    let off = 0;
    while (off < value.length) {
      if (i >= n) throw new Error("file is longer than expected");
      const take = Math.min(buf.length - fill, value.length - off);
      buf.set(value.subarray(off, off + take), fill);
      fill += take; off += take;
      if (fill === buf.length) {
        parts.push(await openChunk(key, prefix, i, i === n - 1, buf) as BlobPart);
        i++;
        if (i < n) { buf = new Uint8Array(ctLen(i)); fill = 0; }
      }
    }
  }
  if (i !== n) throw new Error("file is truncated");
  return new Blob(parts, { type: meta.mime || "application/octet-stream" });
}

export function safeFilename(name: string): string {
  const s = name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").replace(/^[.\s]+/, "").trim().slice(0, 200);
  return s || "selfpush-file";
}

/**
 * A relative path for the downloads folder: the folders a sender's path names (sanitized, at most 8 deep, no
 * "." or ".."), then the file name.
 */
export function safePath(meta: { name: string; path?: string }): string {
  const parts = (meta.path ?? "").split("/").filter((p) => p && p !== "." && p !== "..");
  const name = safeFilename(parts.pop() ?? meta.name);
  const dirs = parts.slice(0, 8).map((d) => safeFilename(d).replace(/[.\s]+$/, "")).filter((d) => d && d !== "selfpush-file");
  return [...dirs, name].join("/");
}
