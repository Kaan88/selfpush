// UnifiedPush delivery: RFC 8291 (Web Push message encryption, aes128gcm, RFC 8188).
// The message itself is only {"pushId": "..."}; real content stays E2E encrypted.

const enc = new TextEncoder();

function b64urlDecode(s: string): Uint8Array {
  const t = s.replace(/-/g, "+").replace(/_/g, "/");
  return Uint8Array.from(atob(t + "=".repeat((4 - (t.length % 4)) % 4)), (c) => c.charCodeAt(0));
}
function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, len: number): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, k, len * 8));
}

export interface UpSubscription { endpoint: string; p256dh: string; auth: string }

export async function encryptWebPush(sub: UpSubscription, plaintext: Uint8Array): Promise<Uint8Array> {
  const uaPublic = b64urlDecode(sub.p256dh); // 65-byte uncompressed point
  const authSecret = b64urlDecode(sub.auth);  // 16 bytes
  const uaKey = await crypto.subtle.importKey("raw", uaPublic, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const as = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
  const asPublic = new Uint8Array((await crypto.subtle.exportKey("raw", as.publicKey)) as ArrayBuffer);
  const ecdhAlg = { name: "ECDH", public: uaKey } as unknown as SubtleCryptoDeriveKeyAlgorithm; // types call it $public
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

/** Returns false if the endpoint is gone (caller should forget it). */
export async function sendUnifiedPush(subJson: string, pushId: string): Promise<boolean> {
  const sub = JSON.parse(subJson) as UpSubscription;
  const body = await encryptWebPush(sub, enc.encode(JSON.stringify({ pushId })));
  const res = await fetch(sub.endpoint, {
    method: "POST",
    headers: { "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream", TTL: "86400", Urgency: "high" },
    body,
  });
  return !(res.status === 404 || res.status === 410);
}
