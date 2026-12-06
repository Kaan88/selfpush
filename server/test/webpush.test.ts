// Round-trip: encrypt with src/webpush.ts, decrypt as a UnifiedPush receiver would (RFC 8291).
import { createECDH, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { encryptWebPush } from "../src/webpush.ts";

const ua = createECDH("prime256v1"); ua.generateKeys();
const auth = randomBytes(16);
const b64u = (b: Buffer) => b.toString("base64url");
const msg = await encryptWebPush({ endpoint: "https://x", p256dh: b64u(ua.getPublicKey()), auth: b64u(auth) }, new TextEncoder().encode('{"pushId":"abc"}'));
const buf = Buffer.from(msg);
const salt = buf.subarray(0, 16), idlen = buf[20], asPub = buf.subarray(21, 21 + idlen), ct = buf.subarray(21 + idlen);
const ecdh = ua.computeSecret(asPub);
const ikm = Buffer.from(hkdfSync("sha256", ecdh, auth, Buffer.concat([Buffer.from("WebPush: info\0"), ua.getPublicKey(), asPub]), 32));
const cek = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16));
const nonce = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12));
const d = createDecipheriv("aes-128-gcm", cek, nonce); d.setAuthTag(ct.subarray(ct.length - 16));
const pt = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
if (pt[pt.length - 1] !== 2) throw new Error("bad padding delimiter");
const text = pt.subarray(0, pt.length - 1).toString();
if (text !== '{"pushId":"abc"}') throw new Error("mismatch: " + text);
console.log("webpush round-trip OK");
