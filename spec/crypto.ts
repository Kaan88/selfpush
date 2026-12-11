// selfpush reference crypto (WebCrypto). Used by the extension and to generate test vectors.
// Spec: docs/protocol.md. Any change here must keep spec/vectors.json passing on all clients.

export const CHUNK_SIZE = 8 * 1024 * 1024; // plaintext bytes per file chunk
export const TAG_LEN = 16;

const enc = new TextEncoder();
const dec = new TextDecoder();

export function b64encode(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
export function b64decode(s: string): Uint8Array {
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}
export function b64urlEncode(bytes: Uint8Array): string {
  return b64encode(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
export function b64urlDecode(s: string): Uint8Array {
  const t = s.replace(/-/g, "+").replace(/_/g, "/");
  return b64decode(t + "=".repeat((4 - (t.length % 4)) % 4));
}

export async function importKey(raw: Uint8Array): Promise<CryptoKey> {
  if (raw.length !== 32) throw new Error("key must be 32 bytes");
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}
export function generateKeyBytes(): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(32));
}

// ---- Push envelope ----

export type Payload =
  | { v: 1; type: "note"; title?: string; body: string }
  | { v: 1; type: "link"; title?: string; body?: string; url: string }
  | { v: 1; type: "file"; title?: string; body?: string; file: FileMeta };

export interface FileMeta {
  name: string;
  mime: string;
  size: number;        // plaintext bytes
  chunkSize: number;   // plaintext bytes per chunk (CHUNK_SIZE)
  noncePrefix: string; // base64, 8 bytes
  thumb?: string;      // images only: base64 JPEG preview, at most 320 px on its longest side and THUMB_MAX bytes
  path?: string;       // files sent as a folder: relative path with "/" (e.g. "Photos/2026/a.jpg"); name is its last part
  group?: FileGroup;   // files sent together: one push per file, all with the same group
}

/** Several files sent in one go. Receivers may show and notify them as one item. */
export interface FileGroup {
  id: string;    // random, base64url, the same for every file of the group
  index: number; // 0-based position of this file
  count: number; // number of files in the group
}

/** Largest preview, in JPEG bytes (≈ 32 KiB of base64, well inside the 64 KiB envelope). */
export const THUMB_MAX = 24 * 1024;
export const THUMB_SIDE = 320;

/** envelope = base64(iv[12] || AES-256-GCM(key, iv, utf8(JSON(payload)))), no AAD. */
export async function sealPayload(key: CryptoKey, payload: Payload, iv = crypto.getRandomValues(new Uint8Array(12))): Promise<string> {
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, enc.encode(JSON.stringify(payload))));
  const out = new Uint8Array(12 + ct.length);
  out.set(iv);
  out.set(ct, 12);
  return b64encode(out);
}

export async function openPayload(key: CryptoKey, envelope: string): Promise<Payload> {
  const raw = b64decode(envelope);
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: raw.subarray(0, 12) }, key, raw.subarray(12));
  return JSON.parse(dec.decode(pt)) as Payload;
}

// ---- File chunks ----

export function chunkIv(noncePrefix: Uint8Array, index: number): Uint8Array {
  const iv = new Uint8Array(12);
  iv.set(noncePrefix);
  new DataView(iv.buffer).setUint32(8, index, false);
  return iv;
}
export function chunkCount(size: number, chunkSize = CHUNK_SIZE): number {
  return Math.max(1, Math.ceil(size / chunkSize));
}

/** Chunk i (0-based): AES-256-GCM, iv = noncePrefix || uint32be(i), aad = [isLast ? 1 : 0]. Output = ct || tag. */
export async function sealChunk(key: CryptoKey, noncePrefix: Uint8Array, index: number, isLast: boolean, plain: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: chunkIv(noncePrefix, index), additionalData: new Uint8Array([isLast ? 1 : 0]) }, key, plain));
}
export async function openChunk(key: CryptoKey, noncePrefix: Uint8Array, index: number, isLast: boolean, cipher: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: chunkIv(noncePrefix, index), additionalData: new Uint8Array([isLast ? 1 : 0]) }, key, cipher));
}

// ---- Pairing QR ----

/** selfpush://pair?server=<url-encoded relay URL>&key=<base64url key, no padding> */
export function pairingUri(server: string, key: Uint8Array): string {
  return `selfpush://pair?server=${encodeURIComponent(server)}&key=${b64urlEncode(key)}`;
}
export function parsePairingUri(uri: string): { server: string; key: Uint8Array } {
  const u = new URL(uri);
  if (u.protocol !== "selfpush:" || u.hostname !== "pair") throw new Error("not a selfpush pairing code");
  const server = u.searchParams.get("server");
  const key = b64urlDecode(u.searchParams.get("key") ?? "");
  if (!server || key.length !== 32) throw new Error("invalid pairing code");
  return { server, key };
}

// ---- Key rotation (docs/key-rotation.md) ----

const zeroSalt = new Uint8Array(32);
const label = (s: string) => enc.encode(s);
/** Joins byte strings with a 0x00 separator between them. */
function joined(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0) + parts.length - 1);
  let off = 0;
  parts.forEach((p, i) => { if (i) out[off++] = 0; out.set(p, off); off += p.length; });
  return out;
}
async function hkdf(ikm: Uint8Array, info: string): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: zeroSalt, info: label(info) }, k, 256));
}
async function hmac(key: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, data));
}
function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
  return d === 0;
}
const ECDH = { name: "ECDH", namedCurve: "P-256" } as const;

/** keyId = base64url(first 8 bytes of SHA-256("selfpush-key-id" || key)). Tells keys apart without revealing them. */
export async function keyId(raw: Uint8Array): Promise<string> {
  const h = new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array([...label("selfpush-key-id"), ...raw])));
  return b64urlEncode(h.subarray(0, 8));
}

/** MAC key derived from the shared key: HKDF-SHA256(salt = 32 zero bytes, ikm = key, info = "selfpush-mac-v1"). */
export function macKey(raw: Uint8Array): Promise<Uint8Array> {
  return hkdf(raw, "selfpush-mac-v1");
}

/** A device's long-term ECDH key, published with a MAC so a relay without the shared key can't swap it. */
export async function generateDeviceKey(): Promise<{ privateKey: CryptoKey; pub: string; pkcs8: string }> {
  const { privateKey, publicKey } = await crypto.subtle.generateKey(ECDH, true, ["deriveBits"]);
  const pub = b64urlEncode(new Uint8Array(await crypto.subtle.exportKey("raw", publicKey)));
  const pkcs8 = b64urlEncode(new Uint8Array(await crypto.subtle.exportKey("pkcs8", privateKey)));
  return { privateKey, pub, pkcs8 };
}
export function importDeviceKey(pkcs8: string): Promise<CryptoKey> {
  return crypto.subtle.importKey("pkcs8", b64urlDecode(pkcs8), ECDH, false, ["deriveBits"]);
}

/** keyMac = base64url(HMAC-SHA256(macKey(key), "selfpush-device-key-v1" 0 deviceId 0 pub)). */
export async function deviceKeyMac(raw: Uint8Array, deviceId: string, pub: string): Promise<string> {
  return b64urlEncode(await hmac(await macKey(raw), joined(label("selfpush-device-key-v1"), label(deviceId), b64urlDecode(pub))));
}
export async function verifyDeviceKeyMac(raw: Uint8Array, deviceId: string, pub: string, mac: string): Promise<boolean> {
  return sameBytes(b64urlDecode(await deviceKeyMac(raw, deviceId, pub)), b64urlDecode(mac));
}

export interface RotationBox { device: string; epub: string; box: string; mac: string }

function rotationMacInput(rid: string, device: string, newKeyId: string, epub: Uint8Array, box: Uint8Array) {
  return joined(label("selfpush-rotate-v1"), label(rid), label(device), label(newKeyId), epub, box);
}
async function wrapKey(privateKey: CryptoKey, peerPub: Uint8Array): Promise<CryptoKey> {
  const pub = await crypto.subtle.importKey("raw", peerPub, ECDH, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: pub }, privateKey, 256));
  return crypto.subtle.importKey("raw", await hkdf(shared, "selfpush-rotate-v1"), "AES-GCM", false, ["encrypt", "decrypt"]);
}

/**
 * Seals `newRaw` for one device: ECDH(ephemeral, devicePub) → HKDF("selfpush-rotate-v1") → AES-GCM with
 * AAD = rid 0 device. The MAC under the old key shows the box comes from a device that held the old key.
 */
export async function sealRotationBox(
  oldRaw: Uint8Array, newRaw: Uint8Array, rid: string, device: string, devicePub: string,
  ephemeral?: CryptoKeyPair, iv = crypto.getRandomValues(new Uint8Array(12)),
): Promise<RotationBox> {
  if (newRaw.length !== 32 || iv.length !== 12) throw new Error("bad rotation input");
  const eph = ephemeral ?? await crypto.subtle.generateKey(ECDH, false, ["deriveBits"]) as CryptoKeyPair;
  const epub = new Uint8Array(await crypto.subtle.exportKey("raw", eph.publicKey));
  const k = await wrapKey(eph.privateKey, b64urlDecode(devicePub));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: joined(label(rid), label(device)) }, k, newRaw));
  const box = new Uint8Array([...iv, ...ct]);
  const mac = await hmac(await macKey(oldRaw), rotationMacInput(rid, device, await keyId(newRaw), epub, box));
  return { device, epub: b64urlEncode(epub), box: b64urlEncode(box), mac: b64urlEncode(mac) };
}

/** Checks the MAC with the old key, decrypts with this device's private key and checks the new key's id. */
export async function openRotationBox(
  oldRaw: Uint8Array, privateKey: CryptoKey, rid: string, device: string, newKeyId: string, b: Omit<RotationBox, "device">,
): Promise<Uint8Array> {
  const epub = b64urlDecode(b.epub), box = b64urlDecode(b.box);
  if (epub.length !== 65 || box.length !== 60) throw new Error("bad rotation box");
  const want = await hmac(await macKey(oldRaw), rotationMacInput(rid, device, newKeyId, epub, box));
  if (!sameBytes(want, b64urlDecode(b.mac))) throw new Error("rotation box MAC does not match the old key");
  const k = await wrapKey(privateKey, epub);
  const raw = new Uint8Array(await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: box.subarray(0, 12), additionalData: joined(label(rid), label(device)) }, k, box.subarray(12)));
  if (await keyId(raw) !== newKeyId) throw new Error("rotation box key does not match its key id");
  return raw;
}
