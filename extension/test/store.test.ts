import { test } from "node:test";
import assert from "node:assert/strict";

// chrome.storage.local stand-in, with a way to hold one write back, set up before the modules load.
const store = new Map<string, unknown>();
let delayNextSet = false;
Object.assign(globalThis, {
  __TARGET__: "chrome",
  chrome: {
    storage: {
      local: {
        get: async (keys: string | string[]) => Object.fromEntries((typeof keys === "string" ? [keys] : keys)
          .filter((k) => store.has(k)).map((k) => [k, structuredClone(store.get(k))])),
        set: async (items: Record<string, unknown>) => {
          if (delayNextSet) { delayNextSet = false; await new Promise((r) => setTimeout(r, 30)); }
          for (const [k, v] of Object.entries(items)) store.set(k, structuredClone(v));
        },
      },
    },
  },
});
const { updateSettings, getSettings, isWebUrl } = await import("../src/store.ts");

test("concurrent settings writes don't lose each other", async () => {
  store.set("settings", { key: "old", lastCreated: 1 });
  delayNextSet = true;
  const first = updateSettings({ lastCreated: 42 }); // reads the old settings, then waits before writing
  await new Promise((r) => setTimeout(r, 5));
  await updateSettings({ key: "new" }); // must wait for the first write, not overwrite it
  await first;
  assert.equal((await getSettings()).key, "new");
  assert.equal((await getSettings()).lastCreated, 42);
});

test("only web links count as links to open", () => {
  for (const u of ["https://example.com/a?b", "http://192.168.1.2:8080/", "HTTPS://EXAMPLE.COM"]) assert.ok(isWebUrl(u), u);
  for (const u of ["javascript:alert(1)", "file:///etc/passwd", "data:text/html,x", "intent://x#Intent;end", "chrome://settings", "not a url", ""]) {
    assert.ok(!isWebUrl(u), u);
  }
});
