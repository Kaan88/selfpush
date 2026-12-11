// The relay as a plain Node server: node:sqlite for state, files on disk for uploads, its own WebSockets,
// the hourly retention job on a timer, and (optionally) the web client at "/".
import { createReadStream } from "node:fs";
import { mkdir, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { extname, join, normalize, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { isApiPath, preflight, withCors } from "../http.ts";
import { HOUR, Relay, type Peer, type RelayConfig } from "../relay.ts";
import { cleanTemp, diskBlobs } from "./disk.ts";
import { openSql } from "./sqlite.ts";
import { accept, refuse } from "./websocket.ts";

export interface NodeRelayOptions {
  /** Holds selfpush.db and the uploaded (encrypted) files. */
  dataDir: string;
  config: RelayConfig;
  port?: number;
  host?: string;
  /** The built web client (web/dist), served at "/". Leave out for an API-only relay. */
  webDir?: string;
  /** Runs the retention job every hour (default true). */
  schedule?: boolean;
  /** Extra routes tried before the API, e.g. the test hooks. */
  extra?: (req: Request) => Promise<Response | undefined>;
}

export interface NodeRelay {
  port: number;
  relay: Relay;
  sql: ReturnType<typeof openSql>;
  close(): Promise<void>;
}

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".json": "application/json",
  ".webmanifest": "application/manifest+json", ".txt": "text/plain; charset=utf-8", ".map": "application/json",
};
// The same headers as web/static/_headers on Cloudflare.
const PAGE_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy": "frame-ancestors 'none'",
};

async function staticFile(webDir: string, pathname: string): Promise<Response> {
  let rel: string;
  try { rel = decodeURIComponent(pathname); } catch { return new Response("bad path", { status: 400 }); }
  if (rel.endsWith("/")) rel += "index.html";
  const root = resolve(webDir);
  const path = resolve(root, "." + normalize("/" + rel));
  const name = path.slice(root.length + 1);
  if (!path.startsWith(root + sep) || name.split(sep).some((p) => p.startsWith(".") || p.startsWith("_"))) {
    return new Response("not found", { status: 404 });
  }
  const st = await stat(path).catch(() => null);
  if (!st?.isFile()) return new Response("not found", { status: 404 });
  return new Response(Readable.toWeb(createReadStream(path)) as never, {
    headers: {
      ...PAGE_HEADERS,
      "Content-Type": TYPES[extname(path)] ?? "application/octet-stream",
      "Content-Length": String(st.size),
      "Cache-Control": "no-cache",
    },
  });
}

function toRequest(req: IncomingMessage): Request {
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(", ") : v);
  }
  const url = `http://${req.headers.host ?? "localhost"}${req.url ?? "/"}`;
  const hasBody = req.method !== "GET" && req.method !== "HEAD";
  return new Request(url, {
    method: req.method,
    headers,
    body: hasBody ? (Readable.toWeb(req) as never) : undefined,
    duplex: "half",
  } as RequestInit);
}

async function send(res: ServerResponse, r: Response) {
  const headers: Record<string, string> = {};
  r.headers.forEach((v, k) => { headers[k] = v; });
  res.writeHead(r.status, headers);
  if (!r.body) { res.end(); return; }
  await pipeline(Readable.fromWeb(r.body as never), res).catch(() => res.destroy());
}

export async function startNodeRelay(opts: NodeRelayOptions): Promise<NodeRelay> {
  // The documented npm start command points DATA_DIR at a folder that may not exist yet.
  await mkdir(opts.dataDir, { recursive: true });
  const sql = openSql(join(opts.dataDir, "selfpush.db"));
  const blobs = await diskBlobs(opts.dataDir);
  await cleanTemp(opts.dataDir);
  const peers = new Set<Peer>();
  const relay = new Relay({
    sql,
    blobs,
    peers: () => [...peers],
    waitUntil: (p) => { p.catch((e) => console.error(e)); },
  }, opts.config);

  const handle = async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    if (url.pathname === "/health") return new Response("ok");
    if (!isApiPath(url.pathname)) {
      if (opts.webDir && (req.method === "GET" || req.method === "HEAD")) return staticFile(opts.webDir, url.pathname);
      return new Response("not found", { status: 404 });
    }
    if (req.method === "OPTIONS") return preflight();
    const extra = await opts.extra?.(req);
    return withCors(extra ?? await relay.fetch(req));
  };

  const server = createServer((req, res) => {
    handle(toRequest(req))
      .then((r) => send(res, r))
      .catch((e) => {
        console.error(e);
        if (!res.headersSent) res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "internal error" }));
      });
  });
  server.on("upgrade", (req, socket, head) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    if (path !== "/ws" || req.headers.upgrade?.toLowerCase() !== "websocket" || !req.headers["sec-websocket-key"]) {
      refuse(socket, 400, "Bad Request");
      return;
    }
    socket.on("error", () => socket.destroy());
    relay.socketDevice(toRequest(req)).then((device) => {
      if (!device) { refuse(socket, 401, "Unauthorized"); return; }
      const ws = accept(req, socket, head, "pb");
      const peer: Peer = { device, send: (d) => ws.send(d), close: (c, r) => ws.close(c, r) };
      peers.add(peer);
      ws.onClose = () => peers.delete(peer);
    }).catch((e) => { console.error(e); refuse(socket, 500, "Internal Server Error"); });
  });

  await new Promise<void>((ok, fail) => {
    server.once("error", fail);
    server.listen(opts.port ?? 8787, opts.host ?? "0.0.0.0", () => ok());
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : opts.port ?? 8787;

  let timer: NodeJS.Timeout | undefined;
  if (opts.schedule !== false) {
    const run = () => relay.alarm().catch((e) => console.error("retention", e));
    timer = setInterval(run, HOUR);
    timer.unref();
    setTimeout(run, 10_000).unref(); // also soon after a restart, in case the relay was down for a while
  }

  return {
    port,
    relay,
    sql,
    async close() {
      if (timer) clearInterval(timer);
      for (const p of peers) p.close(1001, "relay stopping");
      server.closeAllConnections?.();
      await new Promise<void>((ok) => server.close(() => ok()));
      sql.close();
    },
  };
}
