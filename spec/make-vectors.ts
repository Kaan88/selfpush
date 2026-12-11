// Generates spec/vectors.json with fixed keys/IVs. Run: node spec/make-vectors.ts
import { writeFileSync } from "node:fs";
import { createCipheriv, createECDH, createHash, createHmac, hkdfSync } from "node:crypto";
import { importKey, sealPayload, sealChunk, b64encode, pairingUri, type Payload } from "./crypto.ts";

const hex = (s: string) => Uint8Array.from(s.match(/../g)!.map((h) => parseInt(h, 16)));
const keyBytes = hex("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f");
const key = await importKey(keyBytes);

const payloads: { iv: string; payload: Payload }[] = [
  { iv: "a0a1a2a3a4a5a6a7a8a9aaab", payload: { v: 1, type: "note", title: "Hi", body: "Hello, world! 🌍 çğışöü" } },
  { iv: "b0b1b2b3b4b5b6b7b8b9babb", payload: { v: 1, type: "link", url: "https://example.com/a?b=c" } },
  { iv: "c0c1c2c3c4c5c6c7c8c9cacb", payload: { v: 1, type: "file", file: { name: "photo.jpg", mime: "image/jpeg", size: 20, chunkSize: 8, noncePrefix: b64encode(hex("0102030405060708")) } } },
  // An image with a preview (file.thumb: base64 JPEG). Clients that don't show previews ignore it.
  { iv: "c1c2c3c4c5c6c7c8c9cacbcc", payload: { v: 1, type: "file", file: { name: "cat.png", mime: "image/png", size: 20, chunkSize: 8, noncePrefix: b64encode(hex("0102030405060708")), thumb: "/9j/4AAQSkZJRgABAQ==" } } },
  // The second of three files sent as a folder.
  { iv: "c2c3c4c5c6c7c8c9cacbcccd", payload: { v: 1, type: "file", file: { name: "b.txt", mime: "text/plain", size: 20, chunkSize: 8, noncePrefix: b64encode(hex("0102030405060708")), path: "notes/2026/b.txt", group: { id: "Z3JvdXAtaWQ", index: 1, count: 3 } } } },
];

const envelopes = [];
for (const p of payloads) {
  // Implementations must DECRYPT these and compare parsed JSON (field order is not normative).
  envelopes.push({ ivHex: p.iv, payload: p.payload, envelope: await sealPayload(key, p.payload, hex(p.iv)) });
}

// File: 20 bytes, chunkSize 8 for test purposes → chunks of 8, 8, 4.
const plain = Uint8Array.from({ length: 20 }, (_, i) => i);
const prefix = hex("0102030405060708");
const chunks = [];
for (let i = 0, off = 0; off < plain.length; i++, off += 8) {
  const isLast = off + 8 >= plain.length;
  chunks.push({ index: i, isLast, plainB64: b64encode(plain.subarray(off, off + 8)), cipherB64: b64encode(await sealChunk(key, prefix, i, isLast, plain.subarray(off, off + 8))) });
}

// Approve-to-pair fixture generated independently of the extension's WebCrypto.
const newDevice = createECDH("prime256v1");
const approver = createECDH("prime256v1");
newDevice.setPrivateKey(Buffer.from([1]));
approver.setPrivateKey(Buffer.from([14])); // Exercises a leading zero and an unsigned SHA-256 word.
const newPub = newDevice.getPublicKey();
const approverPub = approver.getPublicKey();
const shared = newDevice.computeSecret(approverPub);
const pairKey = Buffer.from(hkdfSync("sha256", shared, Buffer.alloc(32), "selfpush-pair-v1", 32));
const sas = createHash("sha256").update("selfpush-pair-sas").update(newPub).update(approverPub).digest();
const check = (sas.readUInt32BE(0) % 1_000_000).toString().padStart(6, "0");
const id = Buffer.from("00112233445566778899aabbccddeeff", "hex").toString("base64url");
const iv = Buffer.from("d0d1d2d3d4d5d6d7d8d9dadb", "hex");
const cipher = createCipheriv("aes-256-gcm", pairKey, iv);
cipher.setAAD(Buffer.from(id));
const box = Buffer.concat([iv, cipher.update(keyBytes), cipher.final(), cipher.getAuthTag()]).toString("base64url");

// Key rotation fixture (docs/key-rotation.md), also generated with node:crypto only.
const z = Buffer.from([0]);
const newKeyBytes = Buffer.from(hex("202122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f"));
const kid = (k: Uint8Array) => createHash("sha256").update("selfpush-key-id").update(k).digest().subarray(0, 8).toString("base64url");
const oldMac = Buffer.from(hkdfSync("sha256", keyBytes, Buffer.alloc(32), "selfpush-mac-v1", 32));
const device = createECDH("prime256v1");
device.setPrivateKey(Buffer.from([3]));
const eph = createECDH("prime256v1");
eph.setPrivateKey(Buffer.from([5]));
const deviceId = "dev-a";
const rid = Buffer.from("000102030405060708090a0b0c0d0e0f", "hex").toString("base64url");
const keyMac = createHmac("sha256", oldMac).update(Buffer.concat([Buffer.from("selfpush-device-key-v1"), z, Buffer.from(deviceId), z, device.getPublicKey()])).digest("base64url");
const wrap = Buffer.from(hkdfSync("sha256", eph.computeSecret(device.getPublicKey()), Buffer.alloc(32), "selfpush-rotate-v1", 32));
const rIv = Buffer.from("e0e1e2e3e4e5e6e7e8e9eaeb", "hex");
const rCipher = createCipheriv("aes-256-gcm", wrap, rIv);
rCipher.setAAD(Buffer.concat([Buffer.from(rid), z, Buffer.from(deviceId)]));
const rBox = Buffer.concat([rIv, rCipher.update(newKeyBytes), rCipher.final(), rCipher.getAuthTag()]);
const rMac = createHmac("sha256", oldMac).update(Buffer.concat([
  Buffer.from("selfpush-rotate-v1"), z, Buffer.from(rid), z, Buffer.from(deviceId), z, Buffer.from(kid(newKeyBytes)), z, eph.getPublicKey(), z, rBox,
])).digest("base64url");

writeFileSync(new URL("./vectors.json", import.meta.url), JSON.stringify({
  keyHex: "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f",
  envelopes,
  file: { noncePrefixHex: "0102030405060708", chunkSize: 8, plainB64: b64encode(plain), chunks },
  pairing: { server: "https://relay.example.com", uri: pairingUri("https://relay.example.com", keyBytes) },
  approvePairing: {
    id,
    newPrivateHex: newDevice.getPrivateKey().toString("hex").padStart(64, "0"),
    approverPrivateHex: approver.getPrivateKey().toString("hex").padStart(64, "0"),
    newPub: newPub.toString("base64url"),
    approverPub: approverPub.toString("base64url"),
    commit: createHash("sha256").update(newPub).digest("base64url"),
    checkCode: check.slice(0, 3) + " " + check.slice(3),
    sharedHex: shared.toString("hex"),
    pairKeyHex: pairKey.toString("hex"),
    ivHex: iv.toString("hex"),
    box,
  },
  keyRotation: {
    oldKeyId: kid(keyBytes),
    newKeyHex: newKeyBytes.toString("hex"),
    newKeyId: kid(newKeyBytes),
    macKeyHex: oldMac.toString("hex"),
    deviceId,
    devicePrivateHex: device.getPrivateKey().toString("hex").padStart(64, "0"),
    devicePub: device.getPublicKey().toString("base64url"),
    keyMac,
    rid,
    ephemeralPrivateHex: eph.getPrivateKey().toString("hex").padStart(64, "0"),
    ephemeralPub: eph.getPublicKey().toString("base64url"),
    wrapKeyHex: wrap.toString("hex"),
    ivHex: rIv.toString("hex"),
    box: rBox.toString("base64url"),
    mac: rMac,
  },
}, null, 2) + "\n");
console.log("wrote spec/vectors.json");
