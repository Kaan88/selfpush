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
}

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
