// Parts of the Node relay (src/node/) that the shared API tests don't reach.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseRange } from "../src/node/disk.ts";
import { startNodeRelay } from "../src/node/server.ts";

const config = { RETENTION_DAYS: "7", OIDC_ISSUER: "https://issuer.invalid", ALLOWED_EMAIL: "user@example.com" };

test("node relay: Range parsing", () => {
  assert.deepEqual(parseRange("bytes=0-9", 100), { offset: 0, length: 10 });
  assert.deepEqual(parseRange("bytes=90-", 100), { offset: 90, length: 10 });
  assert.deepEqual(parseRange("bytes=-5", 100), { offset: 95, length: 5 });
  assert.deepEqual(parseRange("bytes=50-500", 100), { offset: 50, length: 50 });
  for (const h of [null, "bytes=100-", "bytes=9-1", "bytes=-", "items=0-1", "bytes=0-1,4-5"]) assert.equal(parseRange(h, 100), undefined);
});

test("node relay: creates a missing DATA_DIR", async () => {
  const base = await mkdtemp(join(tmpdir(), "selfpush-node-"));
  const dataDir = join(base, "nested", "data");
  try {
    const node = await startNodeRelay({ dataDir, port: 0, host: "127.0.0.1", schedule: false, config });
    assert.equal((await fetch(`http://127.0.0.1:${node.port}/health`)).status, 200);
    await node.close();
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("node relay: web client files, ping, and data kept across a restart", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "selfpush-node-"));
  const webDir = join(dataDir, "web");
  await mkdir(webDir);
  await writeFile(join(webDir, "index.html"), "<html>selfpush</html>");
  await writeFile(join(webDir, "_headers"), "secret");
  await writeFile(join(dataDir, "outside.txt"), "outside");
  try {
    let node = await startNodeRelay({ dataDir, webDir, port: 0, host: "127.0.0.1", schedule: false, config });
    const base = () => `http://127.0.0.1:${node.port}`;
    const page = await fetch(base() + "/");
    assert.equal(page.status, 200);
    assert.equal(page.headers.get("x-frame-options"), "DENY");
    assert.equal(await page.text(), "<html>selfpush</html>");
    for (const p of ["/_headers", "/../outside.txt", "/%2e%2e/outside.txt", "/selfpush.db"]) {
      assert.equal((await fetch(base() + p)).status, 404, p);
    }
    const vapid = (await (await fetch(base() + "/api/config")).json()).vapidPublicKey;

    const hash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("tok"))),
      (x) => x.toString(16).padStart(2, "0")).join("");
    node.sql.exec("INSERT INTO devices (id, name, kind, token_hash, created) VALUES (?, ?, ?, ?, ?)", "dev", "dev", "browser", hash, Date.now());
    const ws = new WebSocket(`ws://127.0.0.1:${node.port}/ws`, ["pb", "auth.tok"]);
    await new Promise((ok, fail) => { ws.onopen = ok; ws.onerror = fail; });
    assert.equal(ws.protocol, "pb");
    const pong = new Promise((ok) => { ws.onmessage = (e) => ok(e.data); });
    ws.send("ping");
    assert.equal(await pong, "pong");
    ws.close();

    await node.close();
    node = await startNodeRelay({ dataDir, port: 0, host: "127.0.0.1", schedule: false, config });
    assert.equal((await (await fetch(base() + "/api/config")).json()).vapidPublicKey, vapid, "the VAPID key survives a restart");
    assert.equal((await fetch(base() + "/api/devices", { headers: { Authorization: "Bearer tok" } })).status, 200);
    assert.equal((await fetch(base() + "/")).status, 404, "no web client without webDir");
    await node.close();
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});
