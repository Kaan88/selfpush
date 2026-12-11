// Key rotation (docs/key-rotation.md): a long-term device key per device, and rolling a new shared key to the
// remaining devices when one is revoked.
import { Api, type Device } from "./api.ts";
import {
  b64decode, b64encode, b64urlEncode, deviceKeyMac, generateDeviceKey, generateKeyBytes, importDeviceKey, keyId,
  openRotationBox, sealRotationBox, verifyDeviceKeyMac,
} from "./crypto.ts";
import { getSettings, updateSettings, type Settings } from "./store.ts";

/** Old keys kept to read pushes and files sent before a rotation (they expire with the relay's retention). */
export const OLD_KEYS_MAX = 5;

/** The current key first, then older ones. */
export function keyring(s: Settings): string[] {
  return s.key ? [s.key, ...(s.oldKeys ?? []).filter((k) => k !== s.key)] : [];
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
export async function rotationTargets(s: Settings, devices: Device[]): Promise<{ ready: Device[]; missing: Device[] }> {
  const raw = b64decode(s.key!);
  const kid = await keyId(raw);
  const ready: Device[] = [], missing: Device[] = [];
  for (const d of devices) {
    if (d.id === s.deviceId) continue;
    const ok = d.keyPub && d.keyMac && d.keyId === kid && await verifyDeviceKeyMac(raw, d.id, d.keyPub, d.keyMac).catch(() => false);
    (ok ? ready : missing).push(d);
  }
  return { ready, missing };
}

/**
 * Seals a new key for every remaining device that published a device key, uploads the boxes, then switches this
 * browser to the new key. Devices without a device key (older apps) must be paired again.
 */
export async function rollKey(): Promise<{ sent: Device[]; missing: Device[] }> {
  const s = await getSettings();
  if (!s.key) throw new Error("No key to replace.");
  const api = Api.from(s);
  const { ready, missing } = await rotationTargets(s, await api.devices());
  const oldRaw = b64decode(s.key);
  const newRaw = generateKeyBytes();
  const rid = b64urlEncode(crypto.getRandomValues(new Uint8Array(16)));
  if (ready.length) {
    const boxes = await Promise.all(ready.map((d) => sealRotationBox(oldRaw, newRaw, rid, d.id, d.keyPub!)));
    await api.req("POST", "/api/keys", { rid, oldKeyId: await keyId(oldRaw), newKeyId: await keyId(newRaw), boxes });
  }
  await adopt(s, newRaw);
  return { sent: ready, missing };
}

async function adopt(s: Settings, newRaw: Uint8Array): Promise<void> {
  const oldKeys = keyring(s).slice(0, OLD_KEYS_MAX);
  const fresh = await updateSettings({ key: b64encode(newRaw), oldKeys, wrongKeyNotified: false });
  await publishDeviceKey(fresh);
}

interface KeyBox { rid: string; sender: string; created: number; oldKeyId: string; newKeyId: string; epub: string; box: string; mac: string }

/** Opens the new keys waiting for this browser. Returns true if the current key changed. */
export async function receiveKeys(): Promise<boolean> {
  let s = await getSettings();
  if (!s.relay || !s.token || !s.deviceId || !s.key || !s.deviceKey) return false;
  const api = Api.from(s);
  const boxes = await api.json<KeyBox[]>("GET", "/api/keys");
  let changed = false;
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
        if (old.k === s.key || (old.k === s.oldKeys?.[0] && b.newKeyId < current)) { await adopt(s, raw); changed = true; }
        else await updateSettings({ oldKeys: [...(s.oldKeys ?? []), b64encode(raw)].slice(0, OLD_KEYS_MAX) });
        s = await getSettings();
      }
    } catch (e) {
      console.warn("selfpush: key box", b.rid, e);
    }
    await api.req("DELETE", `/api/keys/${encodeURIComponent(b.rid)}`).catch(() => {});
  }
  return changed;
}
