import { test } from "node:test";
import assert from "node:assert/strict";

// The web client's storage stand-in, over a fake localStorage.
const data = new Map<string, string>();
Object.assign(globalThis, {
  localStorage: {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
  },
});
const { ext } = await import("../../web/src/platform.ts");

test("web storage keeps JSON values under a prefix and reports changes", async () => {
  const seen: unknown[] = [];
  ext.storage.onChanged.addListener((c) => seen.push(c));
  assert.deepEqual(await ext.storage.local.get("settings"), {});
  await ext.storage.local.set({ settings: { relay: "https://r.example", key: "k" }, history: [] });
  assert.deepEqual(await ext.storage.local.get("settings"), { settings: { relay: "https://r.example", key: "k" } });
  assert.deepEqual(await ext.storage.local.get(["history", "missing"]), { history: [] });
  assert.ok(data.has("selfpush:settings"));
  assert.equal(seen.length, 1);
  assert.deepEqual((seen[0] as Record<string, { newValue: unknown }>).history.newValue, []);
});
