// Starts a relay for the API tests: the Cloudflare Worker in Miniflare, or with RELAY=node the Node relay
// (src/node/) on a free port with a temporary data folder. The same tests run against both.
// Test hooks live under /api/test/* and exist only in these test builds (test/hooks.ts).
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";

export interface Socket {
  /** The next JSON message, or a rejection after `ms`. */
  next(ms?: number): Promise<any>;
  /** Resolves with the close code. */
  closed(ms?: number): Promise<number>;
  /** Drops messages that arrived but were not read. */
  drain(): void;
  close(): void;
}

export interface Relay {
  request(method: string, path: string, token?: string, body?: unknown, headers?: Record<string, string>): Promise<Response>;
  /** Creates devices whose id and token are both the given string. */
  seed(tokens: string[], kind?: "browser" | "android"): Promise<void>;
  /** Moves every push, file and upload this many ms into the past. */
  age(ms: number): Promise<void>;
  /** Runs the hourly retention job now. */
  alarm(): Promise<void>;
  /** Makes every pairing request expired. */
  expirePairs(): Promise<void>;
  socket(token: string): Promise<Socket>;
  close(): Promise<void>;
  /** Node relay only: the folder holding its database and files. */
  dataDir?: string;
}

const TEST_HUB = `
  import relay from "./src/index.ts";
  import { Hub } from "./src/hub.ts";
  import { testHook } from "./test/hooks.ts";
  export default relay;
  export class TestHub extends Hub {
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (!path.startsWith("/api/test/")) return super.fetch(req);
      const b = req.method === "POST" ? await req.json().catch(() => ({})) : {};
      const ok = await testHook(path, b, this.ctx.storage.sql, () => this.alarm());
      return new Response(ok ? null : "no such hook", { status: ok ? 204 : 404 });
    }
  }`;

function wrap(ws: WebSocket): Socket {
  const queue: any[] = [];
  const waiters: ((m: any) => void)[] = [];
  let code: number | undefined;
  const closeWaiters: ((c: number) => void)[] = [];
  ws.addEventListener("message", (ev) => {
    const data = String(ev.data);
    if (data === "pong") return;
    const m = JSON.parse(data);
    const w = waiters.shift();
    if (w) w(m); else queue.push(m);
  });
  ws.addEventListener("close", (ev) => {
    code = ev.code;
    for (const w of closeWaiters.splice(0)) w(ev.code);
  });
  /** Waits for `list` to call back; on timeout the waiter is removed again, so it can't swallow a later message. */
  const wait = <T>(list: ((v: T) => void)[], ms: number, what: string) => new Promise<T>((resolve, reject) => {
    const waiter = (v: T) => { clearTimeout(timer); resolve(v); };
    const timer = setTimeout(() => {
      list.splice(list.indexOf(waiter), 1);
      reject(new Error(`timed out waiting for ${what}`));
    }, ms);
    list.push(waiter);
  });
  return {
    next(ms = 2000) {
      if (queue.length) return Promise.resolve(queue.shift());
      return wait(waiters, ms, "a websocket message");
    },
    closed(ms = 2000) {
      if (code !== undefined) return Promise.resolve(code);
      return wait(closeWaiters, ms, "the websocket to close");
    },
    drain() { queue.length = 0; },
    close() { try { ws.close(); } catch { /* already closed */ } },
  };
}

/** Which relay the tests run against: "worker" (default) or "node". */
export const relayKind = process.env.RELAY === "node" ? "node" : "worker";

export function startRelay(): Promise<Relay> {
  return relayKind === "node" ? startNode() : startWorker();
}

function client(base: string, request: Relay["request"], openSocket: (token: string) => Promise<Socket>, close: () => Promise<void>): Relay {
  const hook = async (name: string, body: unknown = {}) => {
    const r = await request("POST", `/api/test/${name}`, undefined, body);
    if (r.status !== 204) throw new Error(`hook ${name}: ${r.status} ${await r.text()}`);
  };
  return {
    request,
    seed: (tokens, kind = "browser") => hook("seed", { tokens, kind }),
    age: (ms) => hook("age", { ms }),
    alarm: () => hook("alarm"),
    expirePairs: () => hook("expire-pairs"),
    socket: openSocket,
    close,
  };
}

function requester(send: (url: string, init: RequestInit) => Promise<Response>, base: string): Relay["request"] {
  return (method, path, token, body, headers = {}) => {
    const h: Record<string, string> = { ...headers };
    if (token) h.Authorization = `Bearer ${token}`;
    let b: BodyInit | undefined;
    if (body instanceof Uint8Array) b = body;
    else if (body !== undefined) { b = JSON.stringify(body); h["Content-Type"] = "application/json"; }
    return send(base + path, { method, headers: h, body: b });
  };
}

async function startNode(): Promise<Relay> {
  const { startNodeRelay } = await import("../src/node/server.ts");
  const { testHook } = await import("./hooks.ts");
  const dataDir = await mkdtemp(join(tmpdir(), "selfpush-test-"));
  const node = await startNodeRelay({
    dataDir,
    port: 0,
    host: "127.0.0.1",
    schedule: false,
    config: { RETENTION_DAYS: "7", OIDC_ISSUER: "https://issuer.invalid", ALLOWED_EMAIL: "user@example.com" },
    async extra(req) {
      const path = new URL(req.url).pathname;
      if (!path.startsWith("/api/test/")) return;
      const b = req.method === "POST" ? await req.json().catch(() => ({})) : {};
      const ok = await testHook(path, b, node.sql, () => node.relay.alarm());
      return new Response(ok ? null : "no such hook", { status: ok ? 204 : 404 });
    },
  });
  const base = `http://127.0.0.1:${node.port}`;
  const relay = client(base, requester((url, init) => fetch(url, init), base), async (token) => {
    const ws = new WebSocket(`ws://127.0.0.1:${node.port}/ws`, ["pb", `auth.${token}`]);
    await new Promise<void>((ok, fail) => {
      ws.addEventListener("open", () => ok(), { once: true });
      ws.addEventListener("error", () => fail(new Error("websocket handshake failed")), { once: true });
    });
    return wrap(ws);
  }, async () => {
    await node.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  relay.dataDir = dataDir;
  return relay;
}

async function startWorker(): Promise<Relay> {
  const worker = await build({
    stdin: { resolveDir: fileURLToPath(new URL("..", import.meta.url)), contents: TEST_HUB },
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
    r2Buckets: ["BUCKET"],
    bindings: { RETENTION_DAYS: "7", OIDC_ISSUER: "https://issuer.invalid", ALLOWED_EMAIL: "user@example.com" },
  }));
  const base = "http://relay.test";
  const request = requester((url, init) => mf.dispatchFetch(url, init as never) as unknown as Promise<Response>, base);
  return client(base, request, async (token) => {
    const r = await mf.dispatchFetch(base + "/ws", { headers: { Upgrade: "websocket", "Sec-WebSocket-Protocol": `pb, auth.${token}` } });
    if (r.status !== 101 || !r.webSocket) throw new Error(`websocket handshake: ${r.status}`);
    r.webSocket.accept();
    return wrap(r.webSocket as unknown as WebSocket);
  }, () => mf.dispose());
}
