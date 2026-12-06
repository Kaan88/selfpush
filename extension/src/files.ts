// Chunked encrypted file upload/download (docs/protocol.md §2, §4).
import { CHUNK_SIZE, TAG_LEN, b64decode, b64encode, chunkCount, openChunk, sealChunk, type FileMeta } from "../../spec/crypto.ts";
import type { Api } from "./api.ts";

export const MAX_IN_FLIGHT = 3;
export const RETRIES = 3;

export function cipherSize(size: number, chunkSize = CHUNK_SIZE): number {
  return size + TAG_LEN * chunkCount(size, chunkSize);
}

/** Encrypts and uploads `file`; returns the fileId and the metadata for the envelope. */
export async function uploadFile(
  api: Api, key: CryptoKey, file: Blob & { name?: string },
  onProgress?: (sent: number, total: number) => void,
): Promise<{ fileId: string; meta: FileMeta }> {
  const size = file.size;
  const n = chunkCount(size);
  const noncePrefix = crypto.getRandomValues(new Uint8Array(8));
  const total = cipherSize(size);
  const { fileId } = await api.createFile(total);
  let sent = 0;
  onProgress?.(0, total);

  let next = 0;
  let failed: unknown;
  const worker = async () => {
    while (failed === undefined && next < n) {
      const i = next++; // parts are claimed in order
      const start = i * CHUNK_SIZE;
      const plain = new Uint8Array(await file.slice(start, Math.min(size, start + CHUNK_SIZE)).arrayBuffer());
      const ct = await sealChunk(key, noncePrefix, i, i === n - 1, plain);
      for (let attempt = 0; ; attempt++) {
        try {
          await api.putPart(fileId, i + 1, ct);
          break;
        } catch (e) {
          if (attempt >= RETRIES || (e as { status?: number }).status === 401) { failed = e; return; }
          await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
        }
      }
      sent += ct.length;
      onProgress?.(sent, total);
    }
  };
  await Promise.all(Array.from({ length: Math.min(MAX_IN_FLIGHT, n) }, worker));
  if (failed !== undefined) {
    await api.abortFile(fileId).catch(() => {});
    throw failed;
  }
  await api.completeFile(fileId);
  return {
    fileId,
    meta: {
      name: file.name || "file",
      mime: file.type || "application/octet-stream",
      size,
      chunkSize: CHUNK_SIZE,
      noncePrefix: b64encode(noncePrefix),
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
