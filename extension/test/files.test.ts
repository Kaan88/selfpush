import { test } from "node:test";
import assert from "node:assert/strict";
import { CHUNK_SIZE } from "../../spec/crypto.ts";
import { cipherSize, decryptStream, safePath, uploadFile, UploadError, type UploadState } from "../src/files.ts";

test("safePath keeps a sender's folders but nothing that climbs out", () => {
  assert.equal(safePath({ name: "a.txt" }), "a.txt");
  assert.equal(safePath({ name: "b.txt", path: "photos/2026/b.txt" }), "photos/2026/b.txt");
  assert.equal(safePath({ name: "x", path: "../../etc/passwd" }), "etc/passwd");
  assert.equal(safePath({ name: "x", path: "/abs/./c:d/e?.txt" }), "abs/c_d/e_.txt");
  assert.equal(safePath({ name: "x", path: "a/../.hidden/f" }), "a/hidden/f");
  assert.equal(safePath({ name: "x", path: "1/2/3/4/5/6/7/8/9/10/f" }).split("/").length, 9);
});

/** An in-memory relay for one file; `fail` makes chosen part uploads fail once. */
function fakeRelay(fail: Set<number>) {
  const parts = new Map<number, Uint8Array>();
  let size = 0, completed = false, puts = 0;
  const api = {
    createFile: async (s: number) => { size = s; return { fileId: "f1" }; },
    putPart: async (_id: string, n: number, data: Uint8Array) => {
      if (fail.delete(n)) throw Object.assign(new Error("signed out"), { status: 401 });
      puts++;
      parts.set(n, data);
      return {};
    },
    completeFile: async () => { completed = true; return {}; },
    fileParts: async () => ({ size, completed, parts: [...parts.keys()].sort((a, b) => a - b) }),
  };
  const body = () => new Blob([...parts.keys()].sort((a, b) => a - b).map((n) => parts.get(n)! as BlobPart)).stream();
  return { api, body, puts: () => puts };
}

test("an interrupted upload resumes and sends only the missing parts", async () => {
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  const plain = new Uint8Array(2 * CHUNK_SIZE + 1234).map((_, i) => (i * 7) % 251);
  const file = Object.assign(new Blob([plain]), { name: "big.bin" });
  const relay = fakeRelay(new Set([3]));
  const saved: UploadState[] = [];
  let state: UploadState | undefined;
  await assert.rejects(uploadFile(relay.api as never, key, file, undefined, undefined, async (s) => { saved.push(s); }), (e) => {
    assert.ok(e instanceof UploadError);
    state = e.state;
    return true;
  });
  assert.deepEqual(saved, [state], "the state is kept before parts go up");
  const before = relay.puts();
  let last = 0;
  const up = await uploadFile(relay.api as never, key, file, (sent) => { last = sent; }, state);
  assert.equal(relay.puts() - before, 1, "only the failed part is sent again");
  assert.equal(last, cipherSize(plain.length));
  assert.equal(up.fileId, "f1");
  const out = new Uint8Array(await (await decryptStream(relay.body(), key, up.meta)).arrayBuffer());
  assert.deepEqual(out, plain);
});

test("resuming refuses a different file", async () => {
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  const relay = fakeRelay(new Set([1]));
  let state: UploadState | undefined;
  await uploadFile(relay.api as never, key, new Blob([new Uint8Array(100)]), undefined, undefined, async (s) => { state = s; }).catch(() => {});
  await assert.rejects(uploadFile(relay.api as never, key, new Blob([new Uint8Array(101)]), undefined, state), /doesn't match/);
});
