// Thin wrappers over the reference crypto in spec/crypto.ts (not a fork).
export * from "../../spec/crypto.ts";
import { b64decode, importKey, openPayload, type Payload } from "../../spec/crypto.ts";
import type { Push } from "./store.ts";

const cache = new Map<string, Promise<CryptoKey>>();
export function keyFromB64(b64: string): Promise<CryptoKey> {
  let k = cache.get(b64);
  if (!k) { k = importKey(b64decode(b64)); cache.set(b64, k); }
  return k;
}

export async function decryptPush(keyB64: string, push: Push): Promise<Payload> {
  const p = await openPayload(await keyFromB64(keyB64), push.envelope);
  if (!p || p.v !== 1 || !["note", "link", "file"].includes(p.type)) throw new Error("unsupported payload");
  return p;
}
