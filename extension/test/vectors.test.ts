// Runs spec/vectors.json against the reference crypto and the extension's file code.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  b64decode, b64encode, b64urlEncode, deviceKeyMac, importKey, keyId, macKey, openChunk, openPayload, openRotationBox,
  parsePairingUri, pairingUri, sealPayload, sealRotationBox, verifyDeviceKeyMac,
} from "../../spec/crypto.ts";
import { cipherSize, decryptStream } from "../src/files.ts";
import { derivePairKey, generatePairKeys, openPairBox, pairCheckCode, pairCommit, sealPairBox } from "../src/crypto.ts";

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

const privateKey = (pub: string, scalar: string) => {
  const point = Buffer.from(pub, "base64url");
  return crypto.subtle.importKey("jwk", {
    kty: "EC", crv: "P-256",
    x: point.subarray(1, 33).toString("base64url"),
    y: point.subarray(33).toString("base64url"),
    d: Buffer.from(scalar, "hex").toString("base64url"),
  }, { name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
};

test("approve-to-pair commitment, check code, HKDF and box match the fixture", async () => {
  const p = v.approvePairing;
  assert.equal(await pairCommit(p.newPub), p.commit);
  assert.equal(await pairCheckCode(p.newPub, p.approverPub), p.checkCode);
  const receiver = await derivePairKey(await privateKey(p.newPub, p.newPrivateHex), p.approverPub);
  const sender = await derivePairKey(await privateKey(p.approverPub, p.approverPrivateHex), p.newPub);
  assert.equal(await sealPairBox(await importKey(hex(p.pairKeyHex)), p.id, keyRaw, hex(p.ivHex)), p.box);
  assert.equal(await sealPairBox(sender, p.id, keyRaw, hex(p.ivHex)), p.box);
  assert.deepEqual(await openPairBox(receiver, p.id, p.box), keyRaw);
  await assert.rejects(openPairBox(receiver, p.id + "x", p.box));
});

test("one-time pairing private keys are non-extractable and agree on a box key", async () => {
  const a = await generatePairKeys();
  const b = await generatePairKeys();
  assert.equal(a.privateKey.extractable, false);
  const box = await sealPairBox(await derivePairKey(a.privateKey, b.pub), "fixture", keyRaw);
  assert.deepEqual(await openPairBox(await derivePairKey(b.privateKey, a.pub), "fixture", box), keyRaw);
});

test("key rotation: key ids, device key MAC and the rotation box match the fixture", async () => {
  const r = v.keyRotation;
  const newRaw = hex(r.newKeyHex);
  assert.equal(await keyId(keyRaw), r.oldKeyId);
  assert.equal(await keyId(newRaw), r.newKeyId);
  assert.deepEqual(await macKey(keyRaw), hex(r.macKeyHex));
  assert.equal(await deviceKeyMac(keyRaw, r.deviceId, r.devicePub), r.keyMac);
  assert.equal(await verifyDeviceKeyMac(keyRaw, r.deviceId, r.devicePub, r.keyMac), true);
  assert.equal(await verifyDeviceKeyMac(keyRaw, "dev-b", r.devicePub, r.keyMac), false);
  assert.equal(await verifyDeviceKeyMac(newRaw, r.deviceId, r.devicePub, r.keyMac), false);

  const eph = {
    privateKey: await privateKey(r.ephemeralPub, r.ephemeralPrivateHex),
    publicKey: await crypto.subtle.importKey("raw", Buffer.from(r.ephemeralPub, "base64url"), { name: "ECDH", namedCurve: "P-256" }, true, []),
  };
  const sealed = await sealRotationBox(keyRaw, newRaw, r.rid, r.deviceId, r.devicePub, eph, hex(r.ivHex));
  assert.deepEqual(sealed, { device: r.deviceId, epub: r.ephemeralPub, box: r.box, mac: r.mac });

  const dev = await privateKey(r.devicePub, r.devicePrivateHex);
  assert.deepEqual(await openRotationBox(keyRaw, dev, r.rid, r.deviceId, r.newKeyId, sealed), newRaw);
  // A relay without the old key can't forge or redirect a box.
  await assert.rejects(openRotationBox(newRaw, dev, r.rid, r.deviceId, r.newKeyId, sealed), /MAC/);
  await assert.rejects(openRotationBox(keyRaw, dev, r.rid, "dev-b", r.newKeyId, sealed), /MAC/);
  await assert.rejects(openRotationBox(keyRaw, dev, r.rid, r.deviceId, r.oldKeyId, sealed), /MAC/);
});

test("rotation boxes round-trip with fresh keys", async () => {
  const { generateDeviceKey, importDeviceKey } = await import("../../spec/crypto.ts");
  const d = await generateDeviceKey();
  const newRaw = crypto.getRandomValues(new Uint8Array(32));
  const b = await sealRotationBox(keyRaw, newRaw, "rid", "me", d.pub);
  assert.deepEqual(await openRotationBox(keyRaw, await importDeviceKey(d.pkcs8), "rid", "me", await keyId(newRaw), b), newRaw);
});

test("cipher size formula", () => {
  assert.equal(cipherSize(0), 16);
  assert.equal(cipherSize(8 * 1024 * 1024), 8 * 1024 * 1024 + 16);
  assert.equal(cipherSize(8 * 1024 * 1024 + 1), 8 * 1024 * 1024 + 33);
});
