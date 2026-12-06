// Runs spec/vectors.json against the reference crypto and the extension's file code.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  b64decode, b64encode, b64urlEncode, importKey, openChunk, openPayload, parsePairingUri, pairingUri, sealPayload,
} from "../../spec/crypto.ts";
import { cipherSize, decryptStream } from "../src/files.ts";

const v = JSON.parse(readFileSync(new URL("../../spec/vectors.json", import.meta.url), "utf8"));
const hex = (h: string) => Uint8Array.from(h.match(/../g)!.map((b) => parseInt(b, 16)));
const keyRaw = hex(v.keyHex);

test("envelopes decrypt to the expected payloads", async () => {
  const key = await importKey(keyRaw);
  for (const e of v.envelopes) {
    assert.deepEqual(await openPayload(key, e.envelope), e.payload);
    assert.equal(await sealPayload(key, e.payload, hex(e.ivHex)), e.envelope);
  }
});

test("wrong key fails to decrypt", async () => {
  const other = await importKey(new Uint8Array(32));
  await assert.rejects(openPayload(other, v.envelopes[0].envelope));
});

test("file chunks decrypt", async () => {
  const key = await importKey(keyRaw);
  const prefix = hex(v.file.noncePrefixHex);
  for (const c of v.file.chunks) {
    const pt = await openChunk(key, prefix, c.index, c.isLast, b64decode(c.cipherB64));
    assert.equal(b64encode(pt), c.plainB64);
  }
});

test("streaming decrypt of the whole file (odd network splits)", async () => {
  const key = await importKey(keyRaw);
  const all = Buffer.concat(v.file.chunks.map((c: { cipherB64: string }) => b64decode(c.cipherB64)));
  const plain = b64decode(v.file.plainB64);
  assert.equal(all.length, cipherSize(plain.length, v.file.chunkSize));
  for (const step of [1, 5, 24, 1000]) {
    const body = new ReadableStream<Uint8Array>({
      start(ctrl) { for (let i = 0; i < all.length; i += step) ctrl.enqueue(all.subarray(i, i + step)); ctrl.close(); },
    });
    const meta = { name: "x", mime: "application/octet-stream", size: plain.length, chunkSize: v.file.chunkSize, noncePrefix: b64encode(hex(v.file.noncePrefixHex)) };
    const blob = await decryptStream(body, key, meta);
    assert.deepEqual(new Uint8Array(await blob.arrayBuffer()), plain);
  }
});

test("pairing URI parses and round-trips", () => {
  const p = parsePairingUri(v.pairing.uri);
  assert.equal(p.server, v.pairing.server);
  assert.deepEqual(p.key, keyRaw);
  assert.equal(pairingUri(v.pairing.server, keyRaw), v.pairing.uri);
  assert.equal(b64urlEncode(keyRaw), new URL(v.pairing.uri).searchParams.get("key"));
  assert.throws(() => parsePairingUri("https://example.com"));
});

test("cipher size formula", () => {
  assert.equal(cipherSize(0), 16);
  assert.equal(cipherSize(8 * 1024 * 1024), 8 * 1024 * 1024 + 16);
  assert.equal(cipherSize(8 * 1024 * 1024 + 1), 8 * 1024 * 1024 + 33);
});
