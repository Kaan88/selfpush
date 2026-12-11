// Web Push delivery: RFC 8291 encryption (aes128gcm, RFC 8188) + RFC 8292 VAPID.
// Works for Google's push service (endpoint fcm.googleapis.com/fcm/send/<token>, registered by the
// app through Play services with this relay's VAPID key as sender, no Firebase project) and for
// UnifiedPush distributors.
// The message is a wake event. Real content stays E2E encrypted.

const enc = new TextEncoder();

type Bytes = Uint8Array<ArrayBuffer>;

function b64urlDecode(s: string): Bytes {
  const t = s.replace(/-/g, "+").replace(/_/g, "/");
  return Uint8Array.from(atob(t + "=".repeat((4 - (t.length % 4)) % 4)), (c) => c.charCodeAt(0));
}
function concat(...parts: Uint8Array[]): Bytes {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, len: number): Promise<Bytes> {
  const k = await crypto.subtle.importKey("raw", ikm as Bytes, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: salt as Bytes, info: info as Bytes }, k, len * 8));
}

export interface UpSubscription { endpoint: string; p256dh: string; auth: string }

export async function encryptWebPush(sub: UpSubscription, plaintext: Uint8Array): Promise<Bytes> {
  const uaPublic = b64urlDecode(sub.p256dh); // 65-byte uncompressed point
  const authSecret = b64urlDecode(sub.auth);  // 16 bytes
  const uaKey = await crypto.subtle.importKey("raw", uaPublic, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const as = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
  const asPublic = new Uint8Array((await crypto.subtle.exportKey("raw", as.publicKey)) as ArrayBuffer);
  const ecdhAlg = { name: "ECDH", public: uaKey } as unknown as Parameters<SubtleCrypto["deriveBits"]>[0]; // the Workers types call it $public
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits(ecdhAlg, as.privateKey, 256));

  const ikm = await hkdf(authSecret, ecdh, concat(enc.encode("WebPush: info\0"), uaPublic, asPublic), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, enc.encode("Content-Encoding: nonce\0"), 12);

  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, key, concat(plaintext, new Uint8Array([2]))));

  const header = new Uint8Array(16 + 4 + 1 + asPublic.length);
  header.set(salt);
  new DataView(header.buffer).setUint32(16, 4096, false); // record size
  header[20] = asPublic.length;
  header.set(asPublic, 21);
  return concat(header, ct);
}

function b64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export interface Vapid { publicKey: string /* base64url, 65-byte point */; privateKey: CryptoKey }

/** Creates a new VAPID key pair; returns the private JWK (to store) and the public key. */
export async function createVapid(): Promise<{ jwk: JsonWebKey; publicKey: string }> {
  const kp = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey("jwk", kp.privateKey)) as JsonWebKey;
  const pub = new Uint8Array((await crypto.subtle.exportKey("raw", kp.publicKey)) as ArrayBuffer);
  return { jwk, publicKey: b64url(pub) };
}
export async function loadVapid(jwk: JsonWebKey, publicKey: string): Promise<Vapid> {
  const privateKey = await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  return { publicKey, privateKey };
}

async function vapidHeader(endpoint: string, vapid: Vapid, subject: string): Promise<string> {
  const header = b64url(enc.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = b64url(enc.encode(JSON.stringify({
    aud: new URL(endpoint).origin,
    exp: Math.floor(Date.now() / 1000) + 12 * 3600,
    sub: subject,
  })));
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, vapid.privateKey, enc.encode(`${header}.${claims}`)));
  return `vapid t=${header}.${claims}.${b64url(sig)}, k=${vapid.publicKey}`;
}

/** Returns false if the endpoint is gone (caller should forget it). */
export async function sendWebPush(subJson: string, data: Record<string, string>, vapid: Vapid, subject: string): Promise<boolean> {
  const sub = JSON.parse(subJson) as UpSubscription;
  const body = await encryptWebPush(sub, enc.encode(JSON.stringify(data)));
  const res = await fetch(sub.endpoint, {
    method: "POST",
    headers: {
      Authorization: await vapidHeader(sub.endpoint, vapid, subject),
      "Content-Encoding": "aes128gcm",
      "Content-Type": "application/octet-stream",
      TTL: "86400",
      Urgency: "high",
    },
    body,
  });
  if (!res.ok) console.error("webpush", res.status, await res.text().catch(() => ""));
  return !(res.status === 404 || res.status === 410);
}
