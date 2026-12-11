// Key rotation (docs/key-rotation.md): a long-term device key per device, and rolling a new shared key to the
// remaining devices when one is revoked.
import { Api, type Device } from "./api.ts";
import {
  b64decode, b64encode, b64urlEncode, decryptPushAny, deviceKeyMac, generateDeviceKey, generateKeyBytes, importDeviceKey,
  keyId, openRotationBox, sealRotationBox, verifyDeviceKeyMac,
} from "./crypto.ts";
import { getSettings, updateSettings, type HistoryItem, type Push, type Settings } from "./store.ts";

/** Old keys kept to read pushes and files sent before a rotation (they expire with the relay's retention). */
export const OLD_KEYS_MAX = 5;

/** The current key first, then older ones. */
export function keyring(s: Settings): string[] {
  return s.key ? [s.key, ...(s.oldKeys ?? []).filter((k) => k !== s.key)] : [];
}

/** The key with this keyId among the current and old keys. */
export async function keyById(s: Settings, kid: string): Promise<string | undefined> {
  for (const k of keyring(s)) if (await keyId(b64decode(k)) === kid) return k;
  return undefined;
}

/**
 * The key a history item was opened or sealed with; its file is encrypted with the same key. Items stored before
 * every item named its key: fetch the push again and see which key opens it.
 */
export async function itemKey(s: Settings, item: Pick<HistoryItem, "id" | "keyId">, getPush: (id: string) => Promise<Push>): Promise<string> {
  if (item.keyId) {
    const k = await keyById(s, item.keyId);
    if (!k) throw new Error("This was sent with an encryption key this browser no longer keeps.");
    return k;
  }
  return (await decryptPushAny(keyring(s), await getPush(item.id))).key;
}

/**
 * Old keys after learning `raw`, a new key for `replaced` that this browser doesn't move to: it goes next to
 * the key it replaced, and the oldest key drops out if there are too many. When `replaced` is the key this
 * browser just left (the first old key), `raw` goes after it: that first place is what the concurrent-roll
 * tie-break compares against, so the key just left has to stay there.
 */
export function withOldKey(oldKeys: string[], replaced: string, raw: string): string[] {
  const at = oldKeys.indexOf(replaced);
  const list = at < 0 ? [raw, ...oldKeys]
    : at === 0 ? [oldKeys[0], raw, ...oldKeys.slice(1)]
    : [...oldKeys.slice(0, at), raw, ...oldKeys.slice(at)];
  return list.slice(0, OLD_KEYS_MAX);
}

// Rolling and receiving keys both read and then write key/oldKeys, so they run one at a time. Extension pages roll
// through the background script (message "roll"), so one queue covers everything; the web client is one page.
let keyQueue: Promise<unknown> = Promise.resolve();
export function keyTask<T>(fn: () => Promise<T>): Promise<T> {
  const next = keyQueue.then(fn);
  keyQueue = next.catch(() => {});
  return next;
}
/** Resolves once key work queued so far is done (so a push sealed with a key that is just arriving can open). */
export function keysIdle(): Promise<void> {
  return keyQueue.then(() => {});
}

/** Creates this browser's device key if needed and publishes it, MACed under the current shared key. */
export async function publishDeviceKey(s?: Settings): Promise<void> {
  s ??= await getSettings();
  if (!s.relay || !s.token || !s.deviceId || !s.key) return;
  let { deviceKey, deviceKeyPub } = s;
  if (!deviceKey || !deviceKeyPub) {
    const k = await generateDeviceKey();
    ({ pkcs8: deviceKey, pub: deviceKeyPub } = k);
    s = await updateSettings({ deviceKey, deviceKeyPub, deviceKeyPublished: undefined });
  }
  const raw = b64decode(s.key!);
  const kid = await keyId(raw);
  const published = `${s.deviceId}:${kid}`;
  if (s.deviceKeyPublished === published) return;
  const mac = await deviceKeyMac(raw, s.deviceId!, deviceKeyPub);
  await Api.from(s).req("PATCH", "/api/devices/me", { deviceKey: { pub: deviceKeyPub, keyId: kid, mac } });
  await updateSettings({ deviceKeyPublished: published });
}

/** Devices that can get a new key: their device key is MACed under our current key. */
export async function rotationTargets(s: Settings, devices: Device[], exclude: string[] = []): Promise<{ ready: Device[]; missing: Device[] }> {
  const raw = b64decode(s.key!);
  const kid = await keyId(raw);
  const ready: Device[] = [], missing: Device[] = [];
  for (const d of devices) {
    if (d.id === s.deviceId || exclude.includes(d.id)) continue;
    const ok = d.keyPub && d.keyMac && d.keyId === kid && await verifyDeviceKeyMac(raw, d.id, d.keyPub, d.keyMac).catch(() => false);
    (ok ? ready : missing).push(d);
  }
  return { ready, missing };
}

/**
 * Seals a new key for every remaining device that published a device key, uploads the boxes, then switches this
 * browser to the new key. Devices without a device key (older apps) must be paired again. `exclude`: devices that
 * never get the new key (the one just revoked, even if the relay still lists it). Run it through keyTask().
 */
export async function rollKey(exclude: string[] = []): Promise<{ sent: Device[]; missing: Device[] }> {
  const s = await getSettings();
  if (!s.key) throw new Error("No key to replace.");
  const api = Api.from(s);
  const { ready, missing } = await rotationTargets(s, await api.devices(), exclude);
  const oldRaw = b64decode(s.key);
  const newRaw = generateKeyBytes();
  const rid = b64urlEncode(crypto.getRandomValues(new Uint8Array(16)));
  if (ready.length) {
    const boxes = await Promise.all(ready.map((d) => sealRotationBox(oldRaw, newRaw, rid, d.id, d.keyPub!)));
    await api.req("POST", "/api/keys", { rid, oldKeyId: await keyId(oldRaw), newKeyId: await keyId(newRaw), boxes });
  }
  await adopt(newRaw);
  return { sent: ready, missing };
}

async function adopt(newRaw: Uint8Array): Promise<void> {
  const oldKeys = keyring(await getSettings()).slice(0, OLD_KEYS_MAX);
  const fresh = await updateSettings({ key: b64encode(newRaw), oldKeys, wrongKeyNotified: false });
  await publishDeviceKey(fresh);
}

interface KeyBox { rid: string; sender: string; created: number; oldKeyId: string; newKeyId: string; epub: string; box: string; mac: string }

/**
 * Opens the new keys waiting for this browser. `adopted`: the current key changed; `learned`: some key was added
 * (current or for reading), so pushes that didn't open may open now. Run it through keyTask().
 */
export async function receiveKeys(): Promise<{ adopted: boolean; learned: boolean }> {
  let s = await getSettings();
  if (!s.relay || !s.token || !s.deviceId || !s.key || !s.deviceKey) return { adopted: false, learned: false };
  const api = Api.from(s);
  const boxes = await api.json<KeyBox[]>("GET", "/api/keys");
  let adopted = false, learned = false;
  for (const b of boxes) {
    try {
      const ring = await Promise.all(keyring(s).map(async (k) => ({ k, id: await keyId(b64decode(k)) })));
      const old = ring.find((r) => r.id === b.oldKeyId);
      const known = ring.some((r) => r.id === b.newKeyId);
      if (old && !known) {
        const raw = await openRotationBox(b64decode(old.k), await importDeviceKey(s.deviceKey!), b.rid, s.deviceId!, b.newKeyId, b);
        // A rotation of the key in use moves this browser on. If two devices rolled the same key at once, every
        // device ends up on the new key with the lower id; the other one is still kept for reading.
        const current = await keyId(b64decode(s.key!));
        if (old.k === s.key || (old.k === s.oldKeys?.[0] && b.newKeyId < current)) { await adopt(raw); adopted = true; }
        else await updateSettings({ oldKeys: withOldKey(s.oldKeys ?? [], old.k, b64encode(raw)) });
        learned = true;
        s = await getSettings();
      }
    } catch (e) {
      console.warn("selfpush: key box", b.rid, e);
    }
    await api.req("DELETE", `/api/keys/${encodeURIComponent(b.rid)}`).catch(() => {});
  }
  return { adopted, learned };
}
