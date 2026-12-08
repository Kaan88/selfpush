// Round-trip: encrypt with src/webpush.ts, decrypt as a UnifiedPush receiver would (RFC 8291).
import { createECDH, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { encryptWebPush } from "../src/webpush.ts";

const ua = createECDH("prime256v1"); ua.generateKeys();
const auth = randomBytes(16);
const b64u = (b: Buffer) => b.toString("base64url");
function decryptWake(msg: Uint8Array) {
  const buf = Buffer.from(msg);
  const salt = buf.subarray(0, 16), idlen = buf[20], asPub = buf.subarray(21, 21 + idlen), ct = buf.subarray(21 + idlen);
  const ecdh = ua.computeSecret(asPub);
  const ikm = Buffer.from(hkdfSync("sha256", ecdh, auth, Buffer.concat([Buffer.from("WebPush: info\0"), ua.getPublicKey(), asPub]), 32));
  const cek = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16));
  const nonce = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12));
  const d = createDecipheriv("aes-128-gcm", cek, nonce); d.setAuthTag(ct.subarray(ct.length - 16));
  const pt = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
  if (pt[pt.length - 1] !== 2) throw new Error("bad padding delimiter");
  return pt.subarray(0, pt.length - 1).toString();
}
const msg = await encryptWebPush({ endpoint: "https://x", p256dh: b64u(ua.getPublicKey()), auth: b64u(auth) }, new TextEncoder().encode('{"pushId":"abc"}'));
const text = decryptWake(msg);
if (text !== '{"pushId":"abc"}') throw new Error("mismatch: " + text);
console.log("webpush round-trip OK");

// VAPID: sendWebPush must send a valid ES256 JWT signed by the relay key, aud = endpoint origin.
import { createVapid, loadVapid, sendWebPush } from "../src/webpush.ts";
const v = await createVapid();
let captured: Headers | undefined;
let body: Uint8Array;
globalThis.fetch = (async (_u: string, init: RequestInit) => {
  captured = new Headers(init.headers);
  body = init.body as Uint8Array;
  return new Response(null, { status: 201 });
}) as typeof fetch;
const sub = JSON.stringify({ endpoint: "https://fcm.googleapis.com/fcm/send/tok", p256dh: b64u(ua.getPublicKey()), auth: b64u(auth) });
await sendWebPush(sub, { t: "pair", id: "abc" }, await loadVapid(v.jwk, v.publicKey), "https://github.com/Kaan88/selfpush");
if (decryptWake(body!) !== '{"t":"pair","id":"abc"}') throw new Error("bad pairing wake");
const m = captured!.get("Authorization")!.match(/^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/)!;
if (m[4] !== v.publicKey) throw new Error("k mismatch");
const claims = JSON.parse(Buffer.from(m[2], "base64url").toString());
if (claims.aud !== "https://fcm.googleapis.com") throw new Error("aud " + claims.aud);
const pub = await crypto.subtle.importKey("raw", Buffer.from(v.publicKey, "base64url"), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
const ok = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, pub, Buffer.from(m[3], "base64url"), new TextEncoder().encode(`${m[1]}.${m[2]}`));
if (!ok || captured!.get("Urgency") !== "high") throw new Error("vapid signature invalid");
console.log("vapid JWT OK");
