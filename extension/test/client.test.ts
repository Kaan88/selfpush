// Key rotation bookkeeping, history trimming and resumable sends, against an in-memory relay.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  b64encode, b64decode, generateDeviceKey, importKey, keyId, sealPayload, sealRotationBox, type Payload,
} from "../../spec/crypto.ts";

// chrome.storage.local stand-in, set up before the extension modules load.
const store = new Map<string, unknown>();
Object.assign(globalThis, {
  __TARGET__: "chrome",
  chrome: {
    storage: {
      local: {
        get: async (keys: string | string[]) => Object.fromEntries((typeof keys === "string" ? [keys] : keys)
          .filter((k) => store.has(k)).map((k) => [k, structuredClone(store.get(k))])),
        set: async (items: Record<string, unknown>) => { for (const [k, v] of Object.entries(items)) store.set(k, structuredClone(v)); },
      },
    },
  },
});
const { trimHistory, getHistory, getSettings, mutateHistory, HISTORY_MAX, HISTORY_ITEMS_MAX } = await import("../src/store.ts");
const { withOldKey, keyById, itemKey, keyring, receiveKeys, OLD_KEYS_MAX } = await import("../src/rotation.ts");
const { sendFiles, retryUndecrypted, getPendingUploads, matchSend, toItem } = await import("../src/push.ts");
type HistoryItem = import("../src/store.ts").HistoryItem;
type Push = import("../src/store.ts").Push;

const RELAY = "https://relay.test";
const rawKey = () => crypto.getRandomValues(new Uint8Array(32));
const kidOf = (b64: string) => keyId(b64decode(b64));

/** A fake relay over fetch. */
function fakeRelay() {
  const r = {
    pushes: new Map<string, Push>(),
    files: new Map<string, { size: number; parts: Map<number, Uint8Array>; completed: boolean }>(),
    aborted: [] as string[],
    keyBoxes: [] as unknown[],
    created: 1000,
  };
  let ids = 0;
  const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "Content-Type": "application/json" } });
  globalThis.fetch = (async (input: string, init: RequestInit = {}) => {
    const url = new URL(input);
    const m = init.method ?? "GET";
    const p = url.pathname.split("/").filter(Boolean).slice(1); // after "api"
    const body = typeof init.body === "string" ? JSON.parse(init.body) : init.body;
    if (p[0] === "devices") return json({ ok: true });
    if (p[0] === "keys") return m === "GET" ? json(r.keyBoxes) : json({ ok: true });
    if (p[0] === "files") {
      if (m === "POST" && p.length === 1) { const id = `f${++ids}`; r.files.set(id, { size: body.size, parts: new Map(), completed: false }); return json({ fileId: id }); }
      const f = r.files.get(p[1]);
      if (!f) return json({ error: "not found" }, 404);
      if (m === "DELETE") { r.files.delete(p[1]); r.aborted.push(p[1]); return json({ ok: true }); }
      if (m === "PUT") { f.parts.set(Number(p[3]), body as Uint8Array); return json({ ok: true }); }
      if (m === "GET" && p[2] === "parts") return json({ size: f.size, completed: f.completed, parts: [...f.parts.keys()] });
      if (m === "POST" && p[2] === "complete") { f.completed = true; return json({ ok: true }); }
    }
    if (p[0] === "pushes") {
      if (m === "POST") {
        const push: Push = { id: `p${++ids}`, created: ++r.created, sender: "me", target: body.target, envelope: body.envelope, file_id: body.fileId ?? null };
        r.pushes.set(push.id, push);
        return json(push, 201);
      }
      const push = r.pushes.get(p[1]);
      return push ? json(push) : json({ error: "not found" }, 404);
    }
    return json({ error: "not found" }, 404);
  }) as typeof fetch;
  return r;
}

async function reset(settings: Record<string, unknown>) {
  store.clear();
  store.set("settings", { relay: RELAY, token: "t", deviceId: "me", ...settings });
}

const fileItem = (id: string, created: number, group?: string, thumb = "/9j/AAAA"): HistoryItem => ({
  id, created, sender: "phone", target: null, fileId: `f-${id}`, mine: false,
  payload: { v: 1, type: "file", file: { name: `${id}.jpg`, mime: "image/jpeg", size: 1, chunkSize: 8, noncePrefix: "AAAAAAAAAAA=", thumb, ...(group ? { group: { id: group, index: 0, count: 2 } } : {}) } },
});
const noteItem = (id: string, created: number): HistoryItem => ({
  id, created, sender: "phone", target: null, fileId: null, mine: false, payload: { v: 1, type: "note", body: id },
});

test("history keeps every file of a recent group, without previews past the first entries", () => {
  const group = Array.from({ length: 120 }, (_, i) => fileItem(`g${i}`, 10_000 - i, "G"));
  const notes = Array.from({ length: 60 }, (_, i) => noteItem(`n${i}`, 5_000 - i));
  const kept = trimHistory([...group, ...notes]);
  assert.equal(kept.filter((h) => h.id.startsWith("g")).length, 120, "the whole group");
  assert.equal(kept.filter((h) => h.id.startsWith("n")).length, HISTORY_MAX - 1, "the group counts as one entry");
  const thumbs = kept.map((h) => (h.payload?.type === "file" ? h.payload.file.thumb : undefined));
  assert.ok(thumbs.slice(0, HISTORY_MAX).every(Boolean));
  assert.ok(thumbs.slice(HISTORY_MAX).every((t) => t === undefined));

  const huge = Array.from({ length: HISTORY_ITEMS_MAX + 200 }, (_, i) => fileItem(`h${i}`, 1e6 - i, "H"));
  assert.equal(trimHistory(huge).length, HISTORY_ITEMS_MAX, "bounded");
  const plain = Array.from({ length: 80 }, (_, i) => noteItem(`x${i}`, 1e6 - i));
  assert.equal(trimHistory(plain).length, HISTORY_MAX);
});

test("a key kept for reading goes next to the key it replaced, which stays first; the oldest drops out", () => {
  assert.deepEqual(withOldKey(["K", "a", "b", "c", "d"], "K", "B"), ["K", "B", "a", "b", "c"]);
  assert.deepEqual(withOldKey(["x", "y", "z", "w", "K"], "K", "B"), ["x", "y", "z", "w", "B"]);
  assert.deepEqual(withOldKey(["x"], "K", "B"), ["B", "x"]);
});

test("two rolls of the same key at once: the lower new key wins and the other is kept for reading", async () => {
  const relay = fakeRelay();
  const dev = await generateDeviceKey();
  const k = rawKey();
  const olds = Array.from({ length: OLD_KEYS_MAX }, () => b64encode(rawKey()));
  const a = rawKey(), b = rawKey();
  await reset({ key: b64encode(k), oldKeys: olds, deviceKey: dev.pkcs8, deviceKeyPub: dev.pub });
  for (const [i, n] of [a, b].entries()) {
    const box = await sealRotationBox(k, n, `rid${i}`, "me", dev.pub);
    relay.keyBoxes.push({ rid: `rid${i}`, sender: "x", created: i, oldKeyId: await keyId(k), newKeyId: await keyId(n), ...box });
  }
  assert.deepEqual(await receiveKeys(), { adopted: true, learned: true });
  const s = await getSettings();
  const [low, high] = (await keyId(a)) < (await keyId(b)) ? [a, b] : [b, a];
  assert.equal(s.key, b64encode(low));
  assert.equal(s.oldKeys!.length, OLD_KEYS_MAX);
  assert.deepEqual(s.oldKeys!.slice(0, 2).sort(), [b64encode(high), b64encode(k)].sort(), "both other keys kept, newest first");
});

test("a key kept for reading doesn't hide the key just left from the concurrent-roll tie-break", async () => {
  const relay = fakeRelay();
  const dev = await generateDeviceKey();
  const k = rawKey();
  // Three rolls of k at once, with new key ids in the order low < mid < high.
  const pool: Uint8Array[] = [];
  while (pool.length < 3) {
    const r = rawKey();
    if (pool.every((p) => !p.every((b, i) => b === r[i]))) pool.push(r);
  }
  const byId = (await Promise.all(pool.map(async (r) => ({ r, id: await keyId(r) })))).sort((a, b) => (a.id < b.id ? -1 : 1));
  const [low, mid, high] = byId.map((x) => x.r);
  await reset({ key: b64encode(k), oldKeys: [b64encode(rawKey())], deviceKey: dev.pkcs8, deviceKeyPub: dev.pub });
  // mid is adopted; high is kept for reading; low must still win, because k stays the first old key.
  for (const [i, n] of [mid, high, low].entries()) {
    const box = await sealRotationBox(k, n, `rid${i}`, "me", dev.pub);
    relay.keyBoxes.push({ rid: `rid${i}`, sender: "x", created: i, oldKeyId: await keyId(k), newKeyId: await keyId(n), ...box });
  }
  assert.deepEqual(await receiveKeys(), { adopted: true, learned: true });
  assert.equal((await getSettings()).key, b64encode(low), "the lowest new key wins");
});

test("a history item's key is looked up by its keyId; older items ask the relay", async () => {
  const relay = fakeRelay();
  const cur = b64encode(rawKey()), old = b64encode(rawKey());
  await reset({ key: cur, oldKeys: [old] });
  const s = await getSettings();
  assert.equal(await keyById(s, await kidOf(old)), old);
  assert.equal(await itemKey(s, { id: "x", keyId: await kidOf(cur) }, async () => assert.fail("no fetch")), cur);
  await assert.rejects(itemKey(s, { id: "x", keyId: "unknown" }, async () => assert.fail("no fetch")), /no longer keeps/);
  const env = await sealPayload(await importKey(b64decode(old)), { v: 1, type: "note", body: "hi" });
  relay.pushes.set("p", { id: "p", created: 1, sender: "phone", target: null, envelope: env, file_id: null });
  assert.equal(await itemKey(s, { id: "p" }, async (id) => relay.pushes.get(id)!), old);
  assert.deepEqual(keyring(s), [cur, old]);
});

test("pushes that arrived before their key open once it's there", async () => {
  const relay = fakeRelay();
  const cur = b64encode(rawKey()), later = b64encode(rawKey());
  await reset({ key: cur });
  const payload: Payload = { v: 1, type: "note", body: "early" };
  const push: Push = { id: "p1", created: 5, sender: "phone", target: null, envelope: await sealPayload(await importKey(b64decode(later)), payload), file_id: null };
  relay.pushes.set(push.id, push);
  await mutateHistory(() => [{ ...toItem(push, "me", undefined, "decrypt"), notify: true }, { ...toItem({ ...push, id: "gone" }, "me", undefined, "decrypt") }]);
  assert.equal((await retryUndecrypted()).opened.length, 0, "still no key");
  store.set("settings", { ...(await getSettings()), oldKeys: [later] });
  const r = await retryUndecrypted();
  assert.deepEqual(r.notify.map((h) => h.id), ["p1"]);
  assert.equal(r.left, 0);
  const h = await getHistory();
  assert.deepEqual(h.map((x) => x.id), ["p1"], "a push the relay no longer has is dropped");
  assert.deepEqual(h[0].payload, payload);
  assert.equal(h[0].keyId, await kidOf(later));
  assert.equal(h[0].error, undefined);
});

test("a stopped multi-file send resumes in the same group and skips files already pushed", async () => {
  const relay = fakeRelay();
  const key = b64encode(rawKey());
  await reset({ key });
  const files = ["a", "b", "c"].map((n, i) => ({ file: new File([`content ${n}`], `${n}.txt`, { lastModified: i }), path: `dir/${n}.txt` }));
  const origFetch = globalThis.fetch;
  let posts = 0;
  // The second file's push fails, so this send stops after the first file.
  globalThis.fetch = (async (input: string, init?: RequestInit) => {
    if ((init?.method ?? "GET") === "POST" && new URL(input).pathname === "/api/pushes" && ++posts === 2) {
      return new Response(JSON.stringify({ error: "boom" }), { status: 500 });
    }
    return origFetch(input, init);
  }) as typeof fetch;
  let first: Push[] = [];
  const firstTry = sendFiles(files, null).then((p) => { first = p; });
  await assert.rejects(firstTry);
  assert.equal(first.length, 0);
  assert.equal(relay.pushes.size, 1);
  const sent = [...relay.pushes.values()][0];

  // Picked again, in another order: only b and c go, in the same group, with their original indexes.
  const again = await sendFiles([files[2], files[1], files[0]], null);
  assert.equal(again.length, 2);
  assert.equal(relay.pushes.size, 3);
  const k = await importKey(b64decode(key));
  const { openPayload } = await import("../../spec/crypto.ts");
  const metas = await Promise.all([sent, ...again].map(async (p) => {
    const pl = await openPayload(k, p.envelope);
    assert.equal(pl.type, "file");
    return pl.type === "file" ? pl.file : undefined!;
  }));
  assert.equal(new Set(metas.map((m) => m.group!.id)).size, 1, "one group");
  assert.deepEqual(metas.map((m) => [m.path, m.group!.index]).sort(), [["dir/a.txt", 0], ["dir/b.txt", 1], ["dir/c.txt", 2]]);
  assert.equal(store.get("sends") && (store.get("sends") as unknown[]).length, 0, "the send is done");
  const h = await getHistory();
  assert.ok(h.every((x) => x.keyId), "sent items name their key");
  globalThis.fetch = origFetch;
});

test("matchSend needs the same files", () => {
  const rec = { group: "g", target: null, files: ["a", "b", "a"], done: [], created: 0 };
  assert.deepEqual(matchSend(rec, ["b", "a", "a"]), [1, 0, 2]);
  assert.equal(matchSend(rec, ["a", "b"]), undefined);
  assert.equal(matchSend(rec, ["a", "b", "c"]), undefined);
});

test("an unfinished upload under an older key is dropped and sent again with the current key", async () => {
  const relay = fakeRelay();
  const oldKey = b64encode(rawKey()), key = b64encode(rawKey());
  await reset({ key, oldKeys: [oldKey] });
  const file = new File(["hello"], "h.txt", { lastModified: 7 });
  relay.files.set("stale", { size: 5 + 16, parts: new Map(), completed: false });
  store.set("uploads", [{ fileId: "stale", noncePrefix: "AAAAAAAAAAA=", name: "h.txt", size: 5, lastModified: 7, created: Date.now(), keyId: await kidOf(oldKey) }]);
  const [push] = await sendFiles([{ file }], null);
  assert.deepEqual(relay.aborted, ["stale"]);
  assert.notEqual(push.file_id, "stale");
  assert.equal((await getPendingUploads()).length, 0);
  assert.equal((await getHistory())[0].keyId, await kidOf(key));
});
