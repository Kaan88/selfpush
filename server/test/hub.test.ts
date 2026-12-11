// API tests for devices, pushes, files and retention (docs/protocol.md §2).
import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { relayKind, startRelay, type Relay } from "./harness.ts";
import {
  deviceKeyMac, generateDeviceKey, generateKeyBytes, importDeviceKey, keyId, openRotationBox, sealRotationBox, verifyDeviceKeyMac,
} from "../../spec/crypto.ts";

const DAY = 24 * 3600 * 1000;
const MiB = 1024 * 1024;
let relay: Relay;
let n = 0;
/** Fresh device tokens per test, so tests don't see each other's devices' sockets. */
async function devices(count: number, kind: "browser" | "android" = "browser"): Promise<string[]> {
  const tokens = Array.from({ length: count }, () => `dev${++n}`);
  await relay.seed(tokens, kind);
  return tokens;
}
const req = (...a: Parameters<Relay["request"]>) => relay.request(...a);
async function ok<T = any>(r: Response | Promise<Response>, status = 200): Promise<T> {
  const res = await r;
  const text = await res.text();
  assert.equal(res.status, status, text);
  return text ? JSON.parse(text) : undefined;
}
async function fail(r: Response | Promise<Response>, status: number, error?: RegExp) {
  const res = await r;
  const body = await res.json() as { error: string };
  assert.equal(res.status, status, JSON.stringify(body));
  if (error) assert.match(body.error, error);
}
const bytes = (len: number, seed = 1) => Uint8Array.from({ length: len }, (_, i) => (i * 31 + seed) & 255);

/** Uploads `parts` as parts 1..n and completes the file; returns its id. */
async function upload(token: string, parts: Uint8Array[]): Promise<string> {
  const size = parts.reduce((s, p) => s + p.length, 0);
  const { fileId } = await ok(req("POST", "/api/files", token, { size }), 201);
  for (const [i, p] of parts.entries()) await ok(req("PUT", `/api/files/${fileId}/parts/${i + 1}`, token, p));
  await ok(req("POST", `/api/files/${fileId}/complete`, token, {}));
  return fileId;
}

/** Each test gets its own relay, because aging and the retention job touch every push. */
function test(name: string, fn: () => Promise<void>) {
  nodeTest(name, { timeout: 30_000 }, async () => {
    relay = await startRelay();
    try { await fn(); } finally { await relay.close(); }
  });
}

test("pushes: create, list, get, visibility and live fan-out", async () => {
  const [a, b, c] = await devices(3);
  const [sa, sb, sc] = [await relay.socket(a), await relay.socket(b), await relay.socket(c)];
  await fail(req("POST", "/api/pushes", a, { envelope: "" }), 400, /bad envelope/);
  await fail(req("POST", "/api/pushes", a, { envelope: "x".repeat(64 * 1024 + 1) }), 400, /bad envelope/);
  await fail(req("POST", "/api/pushes", a, { envelope: "x", target: "nobody" }), 400, /unknown target/);
  await fail(req("POST", "/api/pushes", "wrong", { envelope: "x" }), 401);

  const all = await ok(req("POST", "/api/pushes", a, { envelope: "to-all" }), 201);
  assert.equal(all.sender, a);
  assert.equal(all.target, null);
  assert.equal(all.file_id, null);
  assert.deepEqual((await sb.next()).push, all);
  assert.deepEqual((await sc.next()).push, all);

  const direct = await ok(req("POST", "/api/pushes", a, { envelope: "to-b", target: b }), 201);
  assert.ok(direct.created > all.created, "created is strictly increasing");
  assert.deepEqual((await sb.next()).push, direct);
  // The sender and the third device get nothing over the socket.
  await assert.rejects(sa.next(300));
  await assert.rejects(sc.next(300));

  const ids = (list: { id: string }[]) => list.map((p) => p.id);
  const mine = (list: string[]) => list.filter((id) => id === all.id || id === direct.id);
  assert.deepEqual(mine(ids(await ok(req("GET", "/api/pushes?since=0", b)))), [all.id, direct.id]);
  const seenByC = ids(await ok(req("GET", "/api/pushes?since=0", c)));
  assert.ok(seenByC.includes(all.id) && !seenByC.includes(direct.id));
  assert.ok(ids(await ok(req("GET", "/api/pushes?since=0", a))).includes(direct.id), "the sender sees its own targeted push");
  assert.deepEqual(ids(await ok(req("GET", `/api/pushes?since=${all.created}`, b))), [direct.id]);
  assert.deepEqual(await ok(req("GET", `/api/pushes/${direct.id}`, b)), direct);
  await fail(req("GET", `/api/pushes/${direct.id}`, c), 404);

  await ok(req("DELETE", `/api/pushes/${all.id}`, c));
  for (const s of [sa, sb, sc]) assert.deepEqual(await s.next(), { t: "delete", id: all.id });
  await fail(req("GET", `/api/pushes/${all.id}`, b), 404);
  for (const s of [sa, sb, sc]) s.close();
});

test("devices: list, rename, revoke another device and revoke itself", async () => {
  const [a, b, c] = await devices(3);
  const sb = await relay.socket(b);
  const list = await ok<{ id: string; name: string }[]>(req("GET", "/api/devices", a));
  assert.ok([a, b, c].every((id) => list.some((d) => d.id === id)));
  assert.ok(list.every((d) => !("token_hash" in d) && !("up_sub" in d)), "no secrets in the device list");

  await ok(req("PATCH", "/api/devices/me", a, { name: "  Laptop  " }));
  assert.equal((await ok<{ id: string; name: string }[]>(req("GET", "/api/devices", b))).find((d) => d.id === a)!.name, "Laptop");
  await fail(req("PATCH", "/api/devices/me", a, { webPush: { endpoint: "http://insecure", p256dh: "x", auth: "y" } }), 400, /bad webPush/);

  await ok(req("DELETE", `/api/devices/${b}`, a));
  await fail(req("GET", "/api/devices", b), 401);
  // The relay closes the socket with 4001. Miniflare doesn't reliably pass that close frame on to the
  // client, so there this checks the part clients depend on: the revoked socket gets no more pushes.
  if (relayKind === "node") assert.equal(await sb.closed(), 4001);
  await ok(req("POST", "/api/pushes", a, { envelope: "after revoke" }), 201);
  await assert.rejects(sb.next(500));
  await fail(req("GET", "/api/pushes?since=0", b), 401);
  await assert.rejects(relay.socket(b), /handshake/);

  await ok(req("DELETE", "/api/devices/me", c));
  await fail(req("GET", "/api/devices", c), 401);
  const left = await ok<{ id: string }[]>(req("GET", "/api/devices", a));
  assert.ok(!left.some((d) => d.id === b || d.id === c));
});

test("files: chunked upload, missing parts, size mismatch, range download, abort", async () => {
  const [a] = await devices(1);
  await fail(req("POST", "/api/files", a, { size: 0 }), 400, /bad size/);
  await fail(req("POST", "/api/files", a, { size: 4 * 1024 ** 3 + 1 }), 400, /bad size/);
  await fail(req("POST", "/api/files", a, { size: 1.5 }), 400, /bad size/);
  await fail(req("GET", "/api/files/nope", a), 404);

  // Multipart rules (R2): every part but the last has the same size, at least 5 MiB.
  const p1 = bytes(5 * MiB, 1), p2 = bytes(5 * MiB, 2), p3 = bytes(1000, 3);
  const { fileId } = await ok(req("POST", "/api/files", a, { size: p1.length + p2.length + p3.length }), 201);
  await fail(req("PUT", `/api/files/${fileId}/parts/0`, a, p3), 400, /bad part number/);
  await fail(req("PUT", `/api/files/${fileId}/parts/10001`, a, p3), 400, /bad part number/);
  await fail(req("PUT", `/api/files/${fileId}/parts/1`, a, new Uint8Array(0)), 400, /bad part size/);
  await ok(req("PUT", `/api/files/${fileId}/parts/1`, a, p1));
  await ok(req("PUT", `/api/files/${fileId}/parts/3`, a, p3));
  await fail(req("POST", `/api/files/${fileId}/complete`, a, {}), 400, /missing parts/);
  await fail(req("GET", `/api/files/${fileId}`, a), 409, /incomplete/);
  await ok(req("PUT", `/api/files/${fileId}/parts/2`, a, p2));
  await ok(req("POST", `/api/files/${fileId}/complete`, a, {}));
  await ok(req("POST", `/api/files/${fileId}/complete`, a, {}), 200); // idempotent
  await fail(req("PUT", `/api/files/${fileId}/parts/1`, a, p3), 409, /already completed/);

  const whole = await req("GET", `/api/files/${fileId}`, a);
  assert.equal(whole.status, 200);
  assert.equal(whole.headers.get("Accept-Ranges"), "bytes");
  const got = new Uint8Array(await whole.arrayBuffer());
  assert.equal(got.length, p1.length + p2.length + p3.length);
  assert.deepEqual(got.subarray(5 * MiB, 5 * MiB + 16), p2.subarray(0, 16));

  const start = 5 * MiB - 10;
  const part = await req("GET", `/api/files/${fileId}`, a, undefined, { Range: `bytes=${start}-${start + 19}` });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get("Content-Range"), `bytes ${start}-${start + 19}/${got.length}`);
  assert.deepEqual(new Uint8Array(await part.arrayBuffer()), got.subarray(start, start + 20));
  const tail = await req("GET", `/api/files/${fileId}`, a, undefined, { Range: "bytes=-100" });
  assert.equal(tail.status, 206);
  assert.deepEqual(new Uint8Array(await tail.arrayBuffer()), p3.subarray(900));

  // A completed upload whose size differs from the announced one is deleted.
  const { fileId: wrong } = await ok(req("POST", "/api/files", a, { size: 50 }), 201);
  await ok(req("PUT", `/api/files/${wrong}/parts/1`, a, bytes(40)));
  await fail(req("POST", `/api/files/${wrong}/complete`, a, {}), 400, /size mismatch: expected 50, got 40/);
  await fail(req("GET", `/api/files/${wrong}`, a), 404);
  if (relay.dataDir) {
    const left = await readdir(join(relay.dataDir, "files")).catch(() => [] as string[]);
    assert.deepEqual(left.filter((n) => n.includes(wrong)), [], "the joined file is removed from disk too");
  }

  // Aborting an upload.
  const { fileId: aborted } = await ok(req("POST", "/api/files", a, { size: 10 }), 201);
  await ok(req("PUT", `/api/files/${aborted}/parts/1`, a, bytes(10)));
  await ok(req("DELETE", `/api/files/${aborted}`, a));
  await fail(req("POST", `/api/files/${aborted}/complete`, a, {}), 404);
});

test("files: an interrupted upload lists its parts and resumes", async () => {
  const [a] = await devices(1);
  const parts = [bytes(5 * MiB, 1), bytes(5 * MiB, 2), bytes(1000, 3)];
  const size = parts.reduce((s, p) => s + p.length, 0);
  const { fileId } = await ok(req("POST", "/api/files", a, { size }), 201);
  assert.deepEqual(await ok(req("GET", `/api/files/${fileId}/parts`, a)), { size, completed: false, parts: [] });
  await ok(req("PUT", `/api/files/${fileId}/parts/1`, a, parts[0]));
  await ok(req("PUT", `/api/files/${fileId}/parts/3`, a, parts[2]));
  assert.deepEqual(await ok(req("GET", `/api/files/${fileId}/parts`, a)), { size, completed: false, parts: [1, 3] });
  // Sending a part again (same bytes after re-encrypting) is fine.
  await ok(req("PUT", `/api/files/${fileId}/parts/1`, a, parts[0]));
  await ok(req("PUT", `/api/files/${fileId}/parts/2`, a, parts[1]));
  await ok(req("POST", `/api/files/${fileId}/complete`, a, {}));
  assert.deepEqual(await ok(req("GET", `/api/files/${fileId}/parts`, a)), { size, completed: true, parts: [] });
  const got = new Uint8Array(await (await req("GET", `/api/files/${fileId}`, a)).arrayBuffer());
  assert.equal(got.length, size);
  assert.deepEqual(got.subarray(5 * MiB, 5 * MiB + 10), parts[1].subarray(0, 10));
  await fail(req("GET", "/api/files/nope/parts", a), 404);
});

test("file pushes: need a completed file, one push per file, deleting the push deletes the file", async () => {
  const [a, b] = await devices(2);
  const { fileId: pending } = await ok(req("POST", "/api/files", a, { size: 10 }), 201);
  await fail(req("POST", "/api/pushes", a, { envelope: "f", fileId: pending }), 400, /file not uploaded/);
  await fail(req("POST", "/api/pushes", a, { envelope: "f", fileId: "nope" }), 400, /file not uploaded/);

  const fileId = await upload(a, [bytes(10)]);
  const first = await ok(req("POST", "/api/pushes", a, { envelope: "f", fileId }), 201);
  assert.equal(first.file_id, fileId);
  // A second push can't claim the same file, or deleting either push would delete it for both.
  await fail(req("POST", "/api/pushes", b, { envelope: "g", fileId }), 409, /already attached/);
  // The same sender posting again is a retry after a lost response: it gets the push it already made.
  const again = await ok(req("POST", "/api/pushes", a, { envelope: "f2", fileId }), 200);
  assert.equal(again.id, first.id);
  // But not with another target: the file still belongs to the first push.
  await fail(req("POST", "/api/pushes", a, { envelope: "f3", fileId, target: b }), 409, /already attached/);
  // Aborting an upload can't remove a file that a push already uses (a client retrying after a lost response).
  await fail(req("DELETE", `/api/files/${fileId}`, a), 409, /belongs to a push/);
  assert.equal((await req("GET", `/api/files/${fileId}`, b)).status, 200);

  await ok(req("DELETE", `/api/pushes/${first.id}`, b));
  await fail(req("GET", `/api/files/${fileId}`, a), 404);
});

test("retention: the hourly job deletes expired pushes with their files, and orphaned uploads", async () => {
  const [a] = await devices(1);
  const s = await relay.socket(a);
  const oldFile = await upload(a, [bytes(10)]);
  const old = await ok(req("POST", "/api/pushes", a, { envelope: "old", fileId: oldFile }), 201);
  const orphan = await upload(a, [bytes(10)]); // completed but never attached to a push
  const { fileId: stalled } = await ok(req("POST", "/api/files", a, { size: 10 }), 201); // never completed
  await relay.age(8 * DAY);

  const freshFile = await upload(a, [bytes(10)]);
  const fresh = await ok(req("POST", "/api/pushes", a, { envelope: "fresh", fileId: freshFile }), 201);
  const freshOrphan = await upload(a, [bytes(10)]);
  const { fileId: freshUpload } = await ok(req("POST", "/api/files", a, { size: 10 }), 201);
  await relay.alarm();

  assert.deepEqual(await s.next(), { t: "delete", id: old.id });
  await fail(req("GET", `/api/pushes/${old.id}`, a), 404);
  await fail(req("GET", `/api/files/${oldFile}`, a), 404);
  await fail(req("GET", `/api/files/${orphan}`, a), 404);
  await fail(req("POST", `/api/files/${stalled}/complete`, a, {}), 404);

  assert.equal((await req("GET", `/api/pushes/${fresh.id}`, a)).status, 200);
  assert.equal((await req("GET", `/api/files/${freshFile}`, a)).status, 200);
  assert.equal((await req("GET", `/api/files/${freshOrphan}`, a)).status, 200, "orphans get 24 hours to be attached");
  await ok(req("PUT", `/api/files/${freshUpload}/parts/1`, a, bytes(10)));
  await ok(req("POST", `/api/files/${freshUpload}/complete`, a, {}));

  // Six days old: still kept.
  await relay.age(6 * DAY);
  await relay.alarm();
  assert.equal((await req("GET", `/api/pushes/${fresh.id}`, a)).status, 200);
  await relay.age(2 * DAY);
  await relay.alarm();
  await fail(req("GET", `/api/pushes/${fresh.id}`, a), 404);
  s.close();
});

test("key rotation: devices publish keys, a rotation reaches only the devices it names, revoke drops boxes", async () => {
  const [a, b, c] = await devices(3, "android");
  const [sb, sc] = [await relay.socket(b), await relay.socket(c)];
  const oldKey = generateKeyBytes();
  const keys = { b: await generateDeviceKey(), c: await generateDeviceKey() };
  const publish = async (token: string, pub: string, raw = oldKey) =>
    ok(req("PATCH", "/api/devices/me", token, { deviceKey: { pub, keyId: await keyId(raw), mac: await deviceKeyMac(raw, token, pub) } }));

  await fail(req("PATCH", "/api/devices/me", b, { deviceKey: { pub: "x", keyId: "y", mac: "z" } }), 400, /bad deviceKey/);
  const notOnCurve = "BA" + "A".repeat(85);
  await fail(req("PATCH", "/api/devices/me", b, { deviceKey: { pub: notOnCurve, keyId: await keyId(oldKey), mac: "A".repeat(43) } }), 400, /bad deviceKey/);
  await publish(b, keys.b.pub);
  await publish(c, keys.c.pub);
  type Dev = { id: string; keyPub: string | null; keyId: string | null; keyMac: string | null };
  const list = await ok<Dev[]>(req("GET", "/api/devices", a));
  const db = list.find((d) => d.id === b)!;
  assert.equal(list.find((d) => d.id === a)!.keyPub, null, "a device without a key shows null");
  assert.equal(db.keyId, await keyId(oldKey));
  assert.ok(await verifyDeviceKeyMac(oldKey, b, db.keyPub!, db.keyMac!));

  // a revokes c, then rolls a new key to b only.
  await ok(req("DELETE", `/api/devices/${c}`, a));
  const newKey = generateKeyBytes();
  const rid = "AAECAwQFBgcICQoLDA0ODw";
  const box = await sealRotationBox(oldKey, newKey, rid, b, db.keyPub!);
  const body = { rid, oldKeyId: await keyId(oldKey), newKeyId: await keyId(newKey), boxes: [box] };
  await fail(req("POST", "/api/keys", a, { ...body, boxes: [] }), 400, /bad rotation/);
  await fail(req("POST", "/api/keys", a, { ...body, rid: "short" }), 400, /bad rotation/);
  await fail(req("POST", "/api/keys", a, { ...body, boxes: [{ ...box, device: c }] }), 400, /bad box device/);
  await fail(req("POST", "/api/keys", a, { ...body, boxes: [box, box] }), 400, /bad box device/);
  await fail(req("POST", "/api/keys", a, { ...body, boxes: [{ ...box, box: "x" }] }), 400, /bad box/);
  await fail(req("POST", "/api/keys", a, { ...body, boxes: Array.from({ length: 101 }, () => box) }), 400, /too many boxes/);
  await ok(req("POST", "/api/keys", a, body), 201);
  await fail(req("POST", "/api/keys", a, body), 409);
  assert.deepEqual(await sb.next(), { t: "key" });
  await assert.rejects(sc.next(300));

  assert.deepEqual(await ok(req("GET", "/api/keys", a)), [], "the sender has no box");
  const [mine] = await ok<any[]>(req("GET", "/api/keys", b));
  assert.equal(mine.sender, a);
  assert.equal(mine.oldKeyId, body.oldKeyId);
  assert.deepEqual(await openRotationBox(oldKey, await importDeviceKey(keys.b.pkcs8), mine.rid, b, mine.newKeyId, mine), newKey);
  await ok(req("DELETE", `/api/keys/${rid}`, b));
  assert.deepEqual(await ok(req("GET", "/api/keys", b)), []);

  // Boxes go with a revoked device, and expire with the retention period.
  const rid2 = "EBESExQVFhcYGRobHB0eHw";
  await ok(req("POST", "/api/keys", a, { ...body, rid: rid2, boxes: [await sealRotationBox(oldKey, newKey, rid2, b, db.keyPub!)] }), 201);
  await relay.age(8 * DAY);
  await relay.alarm();
  assert.deepEqual(await ok(req("GET", "/api/keys", b)), []);
  const rid3 = "ICEiIyQlJicoKSorLC0uLw";
  await ok(req("POST", "/api/keys", a, { ...body, rid: rid3, boxes: [await sealRotationBox(oldKey, newKey, rid3, b, db.keyPub!)] }), 201);
  await ok(req("DELETE", `/api/devices/${b}`, a));
  await ok(req("PATCH", "/api/devices/me", a, { deviceKey: null }));
});
