// Thin wrappers over the reference crypto in spec/crypto.ts (not a fork).
export * from "../../spec/crypto.ts";
import { b64decode, b64urlDecode, b64urlEncode, importKey, openPayload, type Payload } from "../../spec/crypto.ts";
import type { Push } from "./store.ts";

const cache = new Map<string, Promise<CryptoKey>>();
export function keyFromB64(b64: string): Promise<CryptoKey> {
  let k = cache.get(b64);
  if (!k) { k = importKey(b64decode(b64)); cache.set(b64, k); }
  return k;
}

/** Tries each key in turn (current first, then keys from before a rotation); returns the one that worked. */
export async function decryptPushAny(keys: string[], push: Push): Promise<{ payload: Payload; key: string }> {
  let last: unknown = new Error("no key");
  for (const key of keys) {
    try { return { payload: await decryptPush(key, push), key }; } catch (e) { last = e; }
  }
  throw last;
}

export async function decryptPush(keyB64: string, push: Push): Promise<Payload> {
  const p = await openPayload(await keyFromB64(keyB64), push.envelope);
  if (!p || p.v !== 1 || !["note", "link", "file"].includes(p.type)) throw new Error("unsupported payload");
  return p;
}

const enc = new TextEncoder();
const ecdh = { name: "ECDH", namedCurve: "P-256" };

function pairBytes(value: string, length: number) {
  if (value.length !== Math.ceil(length * 4 / 3) || !/^[\w-]+$/.test(value)) throw new Error("Invalid pairing data.");
  const bytes = b64urlDecode(value);
  if (b64urlEncode(bytes) !== value) throw new Error("Invalid pairing data.");
  return bytes;
}

function pairPoint(pub: string) {
  const bytes = pairBytes(pub, 65);
  if (bytes[0] !== 4) throw new Error("Invalid pairing public key.");
  return bytes;
}

export async function generatePairKeys() {
  const { privateKey, publicKey } = await crypto.subtle.generateKey(ecdh, false, ["deriveBits"]);
  const pub = b64urlEncode(new Uint8Array(await crypto.subtle.exportKey("raw", publicKey)));
  return { privateKey, pub };
}

export async function pairCommit(pub: string): Promise<string> {
  return b64urlEncode(new Uint8Array(await crypto.subtle.digest("SHA-256", pairPoint(pub))));
}

export async function pairCheckCode(newPub: string, approverPub: string): Promise<string> {
  const label = enc.encode("selfpush-pair-sas");
  const input = new Uint8Array(label.length + 130);
  input.set(label);
  input.set(pairPoint(newPub), label.length);
  input.set(pairPoint(approverPub), label.length + 65);
  const digest = await crypto.subtle.digest("SHA-256", input);
  const digits = (new DataView(digest).getUint32(0) % 1_000_000).toString().padStart(6, "0");
  return digits.slice(0, 3) + " " + digits.slice(3);
}

export async function derivePairKey(privateKey: CryptoKey, peerPub: string): Promise<CryptoKey> {
  const publicKey = await crypto.subtle.importKey("raw", pairPoint(peerPub), ecdh, false, []);
  const shared = await crypto.subtle.deriveBits({ name: "ECDH", public: publicKey }, privateKey, 256);
  const material = await crypto.subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(32), info: enc.encode("selfpush-pair-v1") },
    material, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"],
  );
}

export async function sealPairBox(key: CryptoKey, id: string, raw: Uint8Array, iv = crypto.getRandomValues(new Uint8Array(12))) {
  if (raw.length !== 32 || iv.length !== 12) throw new Error("Invalid pairing key or IV.");
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(id) }, key, raw));
  const box = new Uint8Array(12 + ct.length);
  box.set(iv);
  box.set(ct, 12);
  return b64urlEncode(box);
}

export async function openPairBox(key: CryptoKey, id: string, box: string): Promise<Uint8Array> {
  const bytes = pairBytes(box, 60);
  return new Uint8Array(await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: bytes.subarray(0, 12), additionalData: enc.encode(id) }, key, bytes.subarray(12),
  ));
}
