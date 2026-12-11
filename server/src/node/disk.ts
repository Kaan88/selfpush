// Encrypted file blobs as plain files: parts in <dir>/uploads/<id>/<n>, finished files in <dir>/files/<id>.
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, open, readdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { Blobs } from "../relay.ts";

const MAX_PART = 64 * 1024 * 1024;
const safe = (id: string) => {
  if (!/^[\w-]{1,64}$/.test(id)) throw new Error("bad blob id");
  return id;
};
let seq = 0;
const tmpName = () => `.tmp-${process.pid}-${Date.now()}-${seq++}`;

/** Parses "bytes=a-b", "bytes=a-" and "bytes=-n". Anything else, or a range outside the file, means the whole file. */
export function parseRange(header: string | null, size: number): { offset: number; length: number } | undefined {
  const m = header?.match(/^bytes=(\d*)-(\d*)$/);
  if (!m || (!m[1] && !m[2]) || size === 0) return;
  let start: number, end: number;
  if (!m[1]) { start = Math.max(0, size - Number(m[2])); end = size - 1; }
  else { start = Number(m[1]); end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1; }
  if (start >= size || end < start) return;
  return { offset: start, length: end - start + 1 };
}

export async function diskBlobs(dir: string): Promise<Blobs> {
  const files = join(dir, "files");
  const uploads = join(dir, "uploads");
  await mkdir(files, { recursive: true });
  await mkdir(uploads, { recursive: true });
  return {
    async create(id) {
      await mkdir(join(uploads, safe(id)), { recursive: true });
      return id;
    },
    async putPart(id, _uploadId, n, body) {
      const partDir = join(uploads, safe(id));
      await stat(partDir); // the upload must exist
      const tmp = join(partDir, tmpName());
      let size = 0;
      const limit = new Transform({
        transform(chunk: Buffer, _enc, done) {
          size += chunk.length;
          done(size > MAX_PART ? new Error("part too large") : null, chunk);
        },
      });
      try {
        await pipeline(Readable.fromWeb(body as never), limit, createWriteStream(tmp));
        await rename(tmp, join(partDir, String(n)));
      } catch (e) {
        await rm(tmp, { force: true });
        throw e;
      }
      return `${n}-${size}`;
    },
    async complete(id, _uploadId, parts) {
      const partDir = join(uploads, safe(id));
      const tmp = join(files, tmpName());
      const out = await open(tmp, "w");
      let size = 0;
      try {
        for (const { n } of parts) {
          const r = createReadStream(join(partDir, String(n)));
          for await (const chunk of r) { await out.write(chunk as Buffer); size += (chunk as Buffer).length; }
        }
        await out.sync();
      } catch (e) {
        await out.close().catch(() => {});
        await rm(tmp, { force: true });
        throw e;
      }
      await out.close();
      await rename(tmp, join(files, safe(id)));
      await rm(partDir, { recursive: true, force: true });
      return size;
    },
    async abort(id) {
      await rm(join(uploads, safe(id)), { recursive: true, force: true });
    },
    async get(id, headers) {
      const path = join(files, safe(id));
      const st = await stat(path).catch(() => null);
      if (!st) return null;
      const range = parseRange(headers.get("Range"), st.size);
      const stream = range
        ? createReadStream(path, { start: range.offset, end: range.offset + range.length - 1 })
        : createReadStream(path);
      return { body: Readable.toWeb(stream) as never, size: st.size, etag: `"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`, range };
    },
    async delete(id) {
      await rm(join(files, safe(id)), { force: true });
    },
  };
}

/** Leftover temp files from a crash; the relay's own retention job takes care of everything else. */
export async function cleanTemp(dir: string) {
  for (const name of await readdir(join(dir, "files")).catch(() => [] as string[])) {
    if (name.startsWith(".tmp-")) await rm(join(dir, "files", name), { force: true });
  }
}
