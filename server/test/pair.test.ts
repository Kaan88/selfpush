import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { startRelay } from "./harness.ts";

const { approvePairing: v } = JSON.parse(readFileSync(new URL("../../spec/vectors.json", import.meta.url), "utf8"));

test("Hub pairing routes authenticate, enforce transitions and broadcast changes", { timeout: 20_000 }, async () => {
  const relay = await startRelay();
  try {
    const request = relay.request;
    const sender = "new-fixture";
    const approver = "approver-fixture";
    const send = (method: string, path = "", body?: object) => request(method, "/api/pair" + path, sender, body);
    const approve = (method: string, path = "", body?: object) => request(method, "/api/pair" + path, approver, body);

    await relay.seed([sender, approver]);
    assert.equal((await request("GET", "/api/pair")).status, 401);
    const sockets = [await relay.socket(sender), await relay.socket(approver)];
    const wakes = () => Promise.all(sockets.map((s) => s.next()));
    const start = Date.now();
    let wake = wakes();
    const res = await send("POST", "", { commit: v.commit, name: "Fixture browser" });
    assert.equal(res.status, 201);
    const { id, expires } = await res.json() as { id: string; expires: number };
    assert.match(id, /^[\w-]{22}$/);
    assert.ok(expires >= start + 300_000 && expires <= Date.now() + 300_000);
    const path = "/" + id;
    const event = { t: "pair", id };
    assert.deepEqual(await wake, [event, event]);
    assert.deepEqual(await (await approve("GET")).json(), {
      requests: [{ id, name: "Fixture browser", created: expires - 300_000, expires, state: "waiting" }],
    });
    assert.deepEqual(await (await send("GET", path)).json(), { id, name: "Fixture browser", state: "waiting", commit: v.commit, expires });
    assert.equal((await send("POST", path + "/reveal", { pub: v.newPub })).status, 409);
    assert.equal((await approve("POST", path + "/accept", { pub: "invalid" })).status, 400);

    wake = wakes();
    const contenders = await Promise.all([
      approve("POST", path + "/accept", { pub: v.approverPub }),
      approve("POST", path + "/accept", { pub: v.approverPub }),
    ]);
    assert.deepEqual(contenders.map((r) => r.status).sort(), [200, 409]);
    assert.deepEqual(await wake, [event, event]);
    assert.equal((await send("POST", path + "/reveal", { pub: v.approverPub })).status, 400);
    assert.equal((await approve("POST", path + "/key", { box: v.box })).status, 409);

    wake = wakes();
    assert.equal((await send("POST", path + "/reveal", { pub: v.newPub })).status, 200);
    assert.deepEqual(await wake, [event, event]);
    assert.equal((await approve("POST", path + "/key", { box: "invalid" })).status, 400);
    wake = wakes();
    assert.equal((await approve("POST", path + "/key", { box: v.box })).status, 200);
    assert.deepEqual(await wake, [event, event]);
    assert.deepEqual(await (await send("GET", path)).json(), {
      id, name: "Fixture browser", state: "done", commit: v.commit, approverPub: v.approverPub, newPub: v.newPub, box: v.box, expires,
    });
    assert.equal((await approve("POST", path + "/key", { box: v.box })).status, 409);
    for (let i = 0; i < 5; i++) {
      assert.equal((await send("POST", "", { commit: v.commit, name: "Fixture browser" })).status, 201);
    }
    assert.equal((await send("POST", "", { commit: v.commit, name: "Fixture browser" })).status, 409);
    await new Promise((r) => setTimeout(r, 100));
    for (const s of sockets) s.drain();
    wake = wakes();
    assert.equal((await send("DELETE", path)).status, 200);
    assert.deepEqual(await wake, [event, event]);
    assert.equal((await approve("GET", path)).status, 404);
    const list = await (await approve("GET")).json() as { requests: { id: string }[] };
    assert.equal(list.requests.length, 5);
    await relay.expirePairs();
    assert.equal((await approve("POST", "/" + list.requests[0].id + "/accept", { pub: v.approverPub })).status, 404);
    assert.deepEqual(await (await approve("GET")).json(), { requests: [] });
    for (const ws of sockets) ws.close();
  } finally {
    await relay.close();
  }
});
