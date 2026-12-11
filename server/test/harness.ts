// Starts a relay for the API tests. Today: the Cloudflare Worker in Miniflare.
// Test hooks live under /api/test/* and exist only in this test build (TestHub below).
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
}

const TEST_HUB = `
  import relay from "./src/index.ts";
  import { Hub } from "./src/hub.ts";
  export default relay;
  export class TestHub extends Hub {
    async fetch(req) {
      const sql = this.ctx.storage.sql;
      const path = new URL(req.url).pathname;
      if (!path.startsWith("/api/test/")) return super.fetch(req);
      const b = req.method === "POST" ? await req.json().catch(() => ({})) : {};
      if (path === "/api/test/seed") {
        for (const token of b.tokens) {
          const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
          const hash = Array.from(new Uint8Array(bytes), (x) => x.toString(16).padStart(2, "0")).join("");
          sql.exec("INSERT INTO devices (id, name, kind, token_hash, created) VALUES (?, ?, ?, ?, ?)",
            token, token, b.kind ?? "browser", hash, Date.now());
        }
      } else if (path === "/api/test/expire-pairs") {
        sql.exec("UPDATE pairing_requests SET expires = ?", Date.now() - 1);
      } else if (path === "/api/test/age") {
        sql.exec("UPDATE pushes SET created = created - ?", b.ms);
        sql.exec("UPDATE files SET created = created - ?", b.ms);
        sql.exec("UPDATE key_boxes SET created = created - ?", b.ms);
      } else if (path === "/api/test/alarm") {
        await this.alarm();
      } else {
        return new Response("no such hook", { status: 404 });
      }
      return new Response(null, { status: 204 });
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

export async function startRelay(): Promise<Relay> {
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
  const request: Relay["request"] = (method, path, token, body, headers = {}) => {
    const h: Record<string, string> = { ...headers };
    if (token) h.Authorization = `Bearer ${token}`;
    let b: BodyInit | undefined;
    if (body instanceof Uint8Array) b = body;
    else if (body !== undefined) { b = JSON.stringify(body); h["Content-Type"] = "application/json"; }
    return mf.dispatchFetch(base + path, { method, headers: h, body: b }) as unknown as Promise<Response>;
  };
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
    async socket(token) {
      const r = await mf.dispatchFetch(base + "/ws", { headers: { Upgrade: "websocket", "Sec-WebSocket-Protocol": `pb, auth.${token}` } });
      if (r.status !== 101 || !r.webSocket) throw new Error(`websocket handshake: ${r.status}`);
      r.webSocket.accept();
      return wrap(r.webSocket as unknown as WebSocket);
    },
    close: () => mf.dispose(),
  };
}
