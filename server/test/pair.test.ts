import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";

const { approvePairing: v } = JSON.parse(readFileSync(new URL("../../spec/vectors.json", import.meta.url), "utf8"));

test("Hub pairing routes authenticate, enforce transitions and broadcast changes", { timeout: 20_000 }, async () => {
  const worker = await build({
    stdin: {
      resolveDir: fileURLToPath(new URL("..", import.meta.url)),
      contents: `
        import relay from "./src/index.ts";
        import { Hub } from "./src/hub.ts";
        export default relay;
        export class TestHub extends Hub {
          async fetch(req) {
            const sql = this.ctx.storage.sql;
            const path = new URL(req.url).pathname;
            if (path === "/api/test/seed") {
              for (const token of ["new-fixture", "approver-fixture"]) {
                const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
                const hash = Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, "0")).join("");
                sql.exec("INSERT INTO devices (id, name, kind, token_hash, created) VALUES (?, ?, 'browser', ?, ?)",
                  token, token, hash, Date.now());
              }
              return new Response(null, { status: 204 });
            }
            if (path === "/api/test/expire") {
              sql.exec("UPDATE pairing_requests SET expires = ?", Date.now() - 1);
              return new Response(null, { status: 204 });
            }
            return super.fetch(req);
          }
        }`,
    },
    bundle: true,
    format: "esm",
    external: ["cloudflare:workers"],
    write: false,
  });
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: true,
    script: worker.outputFiles[0].text,
    compatibilityDate: "2026-11-01",
    durableObjects: { HUB: { className: "TestHub", useSQLite: true } },
  }));
  try {
    const request = (method: string, path: string, token?: string, body?: object) => mf.dispatchFetch(`http://relay.test${path}`, {
      method,
      headers: { ...(token && { Authorization: `Bearer ${token}` }), ...(body && { "Content-Type": "application/json" }) },
      body: body && JSON.stringify(body),
    });
    const sender = "new-fixture";
    const approver = "approver-fixture";
    const send = (method: string, path = "", body?: object) => request(method, "/api/pair" + path, sender, body);
    const approve = (method: string, path = "", body?: object) => request(method, "/api/pair" + path, approver, body);
    const socket = async (token: string) => {
      const response = await mf.dispatchFetch("http://relay.test/ws", {
        headers: { Upgrade: "websocket", "Sec-WebSocket-Protocol": `pb, auth.${token}` },
      });
      assert.equal(response.status, 101);
      const ws = response.webSocket!;
      ws.accept();
      return ws;
    };
    const nextWake = (ws: Awaited<ReturnType<typeof socket>>) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("missing pairing wake")), 2000);
      ws.addEventListener("message", (event) => {
        clearTimeout(timer);
        resolve(JSON.parse(String(event.data)));
      }, { once: true });
    });

    const seed = await request("POST", "/api/test/seed");
    assert.equal(seed.status, 204, await seed.text());
    assert.equal((await request("GET", "/api/pair")).status, 401);
    const sockets = [await socket(sender), await socket(approver)];
    const wakes = () => Promise.all(sockets.map(nextWake));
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
    wake = wakes();
    assert.equal((await send("DELETE", path)).status, 200);
    assert.deepEqual(await wake, [event, event]);
    assert.equal((await approve("GET", path)).status, 404);
    const list = await (await approve("GET")).json() as { requests: { id: string }[] };
    assert.equal(list.requests.length, 5);
    assert.equal((await request("POST", "/api/test/expire")).status, 204);
    assert.equal((await approve("POST", "/" + list.requests[0].id + "/accept", { pub: v.approverPub })).status, 404);
    assert.deepEqual(await (await approve("GET")).json(), { requests: [] });
    for (const ws of sockets) ws.close();
  } finally {
    await mf.dispose();
  }
});
