// The relay as a Cloudflare Durable Object: SQLite storage, R2 for files, hibernating WebSockets, an hourly alarm.
// All routes and rules are in relay.ts, shared with the Node relay (src/node/).
import { DurableObject } from "cloudflare:workers";
import type { Env } from "./index.ts";
import { HOUR, Relay, type Blobs, type Sql } from "./relay.ts";

function r2Blobs(bucket: R2Bucket): Blobs {
  return {
    async create(id) {
      return (await bucket.createMultipartUpload(id, { httpMetadata: { contentType: "application/octet-stream" } })).uploadId;
    },
    async putPart(id, uploadId, n, body) {
      return (await bucket.resumeMultipartUpload(id, uploadId).uploadPart(n, body)).etag;
    },
    async complete(id, uploadId, parts) {
      return (await bucket.resumeMultipartUpload(id, uploadId).complete(parts.map((x) => ({ partNumber: x.n, etag: x.etag })))).size;
    },
    async abort(id, uploadId) {
      await bucket.resumeMultipartUpload(id, uploadId).abort();
    },
    async get(id, headers) {
      const obj = await bucket.get(id, { range: headers });
      if (!obj) return null;
      let range: { offset: number; length: number } | undefined;
      if (obj.range && "offset" in obj.range) {
        const offset = obj.range.offset ?? 0;
        range = { offset, length: obj.range.length ?? obj.size - offset };
      }
      return { body: obj.body, size: obj.size, etag: obj.httpEtag, range };
    },
    async delete(id) {
      await bucket.delete(id);
    },
  };
}

export class Hub extends DurableObject<Env> {
  private relay: Relay;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const storage = ctx.storage.sql;
    const sql: Sql = { exec: (query, ...bindings) => storage.exec(query, ...bindings) as never };
    this.relay = new Relay({
      sql,
      blobs: r2Blobs(env.BUCKET),
      peers: () => ctx.getWebSockets().map((ws) => ({
        device: ctx.getTags(ws)[0],
        send: (data: string) => ws.send(data),
        close: (code: number, reason: string) => ws.close(code, reason),
      })),
      waitUntil: (p) => ctx.waitUntil(p),
    }, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    ctx.blockConcurrencyWhile(async () => {
      if ((await ctx.storage.getAlarm()) === null) await ctx.storage.setAlarm(Date.now() + HOUR);
    });
  }

  async fetch(req: Request): Promise<Response> {
    if (new URL(req.url).pathname === "/ws" && req.headers.get("Upgrade") === "websocket") {
      const device = await this.relay.socketDevice(req);
      if (!device) return Response.json({ error: "unauthorized" }, { status: 401 });
      const pair = new WebSocketPair();
      this.ctx.acceptWebSocket(pair[1], [device]);
      return new Response(null, { status: 101, webSocket: pair[0], headers: { "Sec-WebSocket-Protocol": "pb" } });
    }
    return this.relay.fetch(req);
  }

  async alarm() {
    await this.relay.alarm();
    await this.ctx.storage.setAlarm(Date.now() + HOUR);
  }

  async webSocketMessage() { /* clients only send "ping" (auto-responded) */ }
  async webSocketClose(ws: WebSocket, code: number) {
    try { ws.close(code, "bye"); } catch { /* already closed */ }
  }
}
