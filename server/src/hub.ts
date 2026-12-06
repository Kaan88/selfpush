import { DurableObject } from "cloudflare:workers";
import type { Env } from "./index";
import { verifySso } from "./oidc";
import { sendFcm } from "./fcm";
import { sendWebPush, createVapid, loadVapid, type Vapid } from "./webpush";

const MAX_ENVELOPE = 64 * 1024;
const MAX_FILE = 4 * 1024 ** 3; // 4 GiB
const MAX_PART = 64 * 1024 * 1024;
const UPLOAD_GRACE_MS = 24 * 3600 * 1000;
const HOUR = 3600 * 1000;

type Device = { id: string; name: string; kind: string; fcm_token: string | null; up_sub: string | null; created: number };
type WebPushSub = { endpoint: string; p256dh: string; auth: string };
type Push = { id: string; created: number; sender: string; target: string | null; envelope: string; file_id: string | null };
type FileRow = { id: string; upload_id: string; size: number; completed: number; created: number };

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
const err = (status: number, msg: string) => json({ error: msg }, status);

function randomId(bytes = 16): string {
  const b = crypto.getRandomValues(new Uint8Array(bytes));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
async function sha256(s: string): Promise<string> {
  const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(h)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

export class Hub extends DurableObject<Env> {
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS devices (id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE, fcm_token TEXT, created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS pushes (id TEXT PRIMARY KEY, created INTEGER NOT NULL, sender TEXT NOT NULL,
        target TEXT, envelope TEXT NOT NULL, file_id TEXT);
      CREATE INDEX IF NOT EXISTS pushes_created ON pushes(created);
      CREATE TABLE IF NOT EXISTS files (id TEXT PRIMARY KEY, upload_id TEXT NOT NULL, size INTEGER NOT NULL,
        completed INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS file_parts (file_id TEXT NOT NULL, n INTEGER NOT NULL, etag TEXT NOT NULL,
        PRIMARY KEY (file_id, n));
    `);
    this.sql.exec("CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
    // v2: Web Push subscription (JSON {endpoint, p256dh, auth}): Google push or UnifiedPush
    if (!this.sql.exec("SELECT 1 FROM pragma_table_info('devices') WHERE name = 'up_sub'").toArray().length) {
      this.sql.exec("ALTER TABLE devices ADD COLUMN up_sub TEXT");
    }
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    ctx.blockConcurrencyWhile(async () => {
      if ((await ctx.storage.getAlarm()) === null) await ctx.storage.setAlarm(Date.now() + HOUR);
    });
  }

  private vapid?: Vapid;
  /** The relay's own VAPID key, created on first use and kept forever (rotating it breaks every phone's registration). */
  private async getVapid(): Promise<Vapid> {
    if (this.vapid) return this.vapid;
    let row = this.sql.exec<{ v: string }>("SELECT v FROM kv WHERE k = 'vapid'").toArray()[0];
    if (!row) {
      const created = await createVapid();
      this.sql.exec("INSERT OR IGNORE INTO kv (k, v) VALUES ('vapid', ?)", JSON.stringify(created));
      row = this.sql.exec<{ v: string }>("SELECT v FROM kv WHERE k = 'vapid'").toArray()[0];
    }
    const { jwk, publicKey } = JSON.parse(row.v) as { jwk: JsonWebKey; publicKey: string };
    return (this.vapid = await loadVapid(jwk, publicKey));
  }

  /** VAPID "sub": an https URL or mailto. The relay's own address is fine. */
  private vapidSubject = "https://github.com/Kaan88/selfpush";

  private get retentionMs() {
    return (Number(this.env.RETENTION_DAYS) || 7) * 24 * HOUR;
  }

  private async auth(req: Request, token?: string): Promise<Device | null> {
    token ??= req.headers.get("Authorization")?.replace(/^Bearer\s+/i, "");
    if (!token) return null;
    const rows = this.sql
      .exec<Device>("SELECT id, name, kind, fcm_token, up_sub, created FROM devices WHERE token_hash = ?", await sha256(token))
      .toArray();
    return rows[0] ?? null;
  }

  async fetch(req: Request): Promise<Response> {
    try {
      return await this.route(req);
    } catch (e) {
      console.error(e);
      return err(500, "internal error");
    }
  }

  private async route(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const p = url.pathname.split("/").filter(Boolean); // ["api", ...] or ["ws"]
    const m = req.method;

    // --- public config: lets a device find the login provider from the relay URL alone ---
    if (m === "GET" && url.pathname === "/api/config") {
      return json({ issuer: this.env.OIDC_ISSUER, retentionDays: Number(this.env.RETENTION_DAYS) || 7, vapidPublicKey: (await this.getVapid()).publicKey });
    }

    // --- registration via SSO (no device auth) ---
    if (m === "POST" && url.pathname === "/api/devices") return this.register(req);

    // --- websocket ---
    if (url.pathname === "/ws") {
      if (req.headers.get("Upgrade") !== "websocket") return err(426, "expected websocket");
      const protos = (req.headers.get("Sec-WebSocket-Protocol") ?? "").split(",").map((s) => s.trim());
      const tok = protos.find((s) => s.startsWith("auth."))?.slice(5);
      const dev = await this.auth(req, tok);
      if (!dev) return err(401, "unauthorized");
      const pair = new WebSocketPair();
      this.ctx.acceptWebSocket(pair[1], [dev.id]);
      return new Response(null, { status: 101, webSocket: pair[0], headers: { "Sec-WebSocket-Protocol": "pb" } });
    }

    const dev = await this.auth(req);
    if (!dev) return err(401, "unauthorized");

    // --- devices ---
    if (p[1] === "devices") {
      if (m === "GET" && p.length === 2) {
        return json(this.sql.exec("SELECT id, name, kind, created FROM devices ORDER BY created").toArray());
      }
      if (m === "PATCH" && p[2] === "me") {
        const b = (await req.json()) as { name?: string; fcmToken?: string | null; webPush?: WebPushSub | null; unifiedPush?: WebPushSub | null };
        if (typeof b.name === "string" && b.name.trim()) this.sql.exec("UPDATE devices SET name = ? WHERE id = ?", b.name.trim().slice(0, 64), dev.id);
        if (b.fcmToken !== undefined) this.sql.exec("UPDATE devices SET fcm_token = ? WHERE id = ?", b.fcmToken, dev.id);
        const wp = b.webPush !== undefined ? b.webPush : b.unifiedPush; // "unifiedPush" = old name
        if (wp !== undefined) {
          const up = wp;
          if (up && !(typeof up.endpoint === "string" && up.endpoint.startsWith("https://") && typeof up.p256dh === "string" && typeof up.auth === "string")) {
            return err(400, "bad webPush");
          }
          this.sql.exec("UPDATE devices SET up_sub = ? WHERE id = ?", up ? JSON.stringify(up) : null, dev.id);
        }
        return json({ ok: true });
      }
      if (m === "DELETE" && p[2]) {
        const id = p[2] === "me" ? dev.id : p[2];
        this.sql.exec("DELETE FROM devices WHERE id = ?", id);
        for (const ws of this.ctx.getWebSockets(id)) ws.close(4001, "revoked");
        return json({ ok: true });
      }
    }

    // --- pushes ---
    if (p[1] === "pushes") {
      if (m === "POST" && p.length === 2) return this.createPush(req, dev);
      if (m === "GET" && p.length === 2) {
        const since = Number(url.searchParams.get("since") ?? 0);
        const rows = this.sql
          .exec<Push>("SELECT * FROM pushes WHERE created > ? AND (target IS NULL OR target = ? OR sender = ?) ORDER BY created LIMIT 500", since, dev.id, dev.id)
          .toArray();
        return json(rows);
      }
      if (m === "GET" && p[2]) {
        const row = this.sql.exec<Push>("SELECT * FROM pushes WHERE id = ? AND (target IS NULL OR target = ? OR sender = ?)", p[2], dev.id, dev.id).toArray()[0];
        return row ? json(row) : err(404, "not found");
      }
      if (m === "DELETE" && p[2]) {
        await this.deletePush(p[2]);
        return json({ ok: true });
      }
    }

    // --- files (chunked upload) ---
    if (p[1] === "files") return this.files(req, p, m);

    return err(404, "not found");
  }

  private async register(req: Request): Promise<Response> {
    const b = (await req.json().catch(() => ({}))) as { ssoAccessToken?: string; name?: string; kind?: string };
    if (!b.ssoAccessToken || !b.name || (b.kind !== "browser" && b.kind !== "android")) return err(400, "bad request");
    const email = await verifySso(b.ssoAccessToken, this.env.OIDC_ISSUER, this.env.ALLOWED_EMAIL);
    if (!email) return err(403, "sso rejected");
    const id = randomId(9);
    const token = randomId(32);
    this.sql.exec(
      "INSERT INTO devices (id, name, kind, token_hash, created) VALUES (?, ?, ?, ?, ?)",
      id, b.name.trim().slice(0, 64), b.kind, await sha256(token), Date.now(),
    );
    return json({ id, token }, 201);
  }

  private async createPush(req: Request, dev: Device): Promise<Response> {
    const b = (await req.json().catch(() => ({}))) as { target?: string | null; envelope?: string; fileId?: string | null };
    if (typeof b.envelope !== "string" || !b.envelope || b.envelope.length > MAX_ENVELOPE) return err(400, "bad envelope");
    const target = b.target ?? null;
    if (target && !this.sql.exec("SELECT 1 FROM devices WHERE id = ?", target).toArray().length) return err(400, "unknown target");
    if (b.fileId) {
      const f = this.sql.exec<FileRow>("SELECT * FROM files WHERE id = ?", b.fileId).toArray()[0];
      if (!f?.completed) return err(400, "file not uploaded");
    }
    const push: Push = { id: randomId(12), created: this.nextCreated(), sender: dev.id, target, envelope: b.envelope, file_id: b.fileId ?? null };
    this.sql.exec(
      "INSERT INTO pushes (id, created, sender, target, envelope, file_id) VALUES (?, ?, ?, ?, ?, ?)",
      push.id, push.created, push.sender, push.target, push.envelope, push.file_id,
    );
    this.broadcast({ t: "push", push }, (devId) => devId !== dev.id && (!target || devId === target));
    this.ctx.waitUntil(this.notifyAndroid(push));
    return json(push, 201);
  }

  /** Strictly increasing ms timestamps, so "?since=<created>" catch-up never skips a push. */
  private nextCreated(): number {
    const last = this.sql.exec<{ m: number | null }>("SELECT MAX(created) AS m FROM pushes").one().m ?? 0;
    return Math.max(Date.now(), last + 1);
  }

  private async notifyAndroid(push: Push) {
    const sa = this.env.FCM_SERVICE_ACCOUNT;
    const targets = this.sql
      .exec<Device>("SELECT id, fcm_token, up_sub FROM devices WHERE kind = 'android' AND (fcm_token IS NOT NULL OR up_sub IS NOT NULL) AND id != ? AND (? IS NULL OR id = ?)", push.sender, push.target, push.target)
      .toArray();
    await Promise.all(targets.map(async (d) => {
      try {
        // Web Push (Google push without Firebase, or UnifiedPush) wins over a custom-build FCM token.
        if (d.up_sub) {
          if (!(await sendWebPush(d.up_sub, push.id, await this.getVapid(), this.vapidSubject))) this.sql.exec("UPDATE devices SET up_sub = NULL WHERE id = ?", d.id);
        } else if (d.fcm_token && sa) {
          if (!(await sendFcm(sa, d.fcm_token, push.id))) this.sql.exec("UPDATE devices SET fcm_token = NULL WHERE id = ?", d.id);
        }
      } catch (e) {
        console.error("wake", d.id, e);
      }
    }));
  }

  private broadcast(msg: unknown, filter: (deviceId: string) => boolean) {
    const data = JSON.stringify(msg);
    for (const ws of this.ctx.getWebSockets()) {
      const [devId] = this.ctx.getTags(ws);
      if (filter(devId)) {
        try { ws.send(data); } catch { /* closed */ }
      }
    }
  }

  private async deletePush(id: string) {
    const row = this.sql.exec<Push>("SELECT file_id FROM pushes WHERE id = ?", id).toArray()[0];
    if (!row) return;
    this.sql.exec("DELETE FROM pushes WHERE id = ?", id);
    if (row.file_id) await this.deleteFile(row.file_id);
    this.broadcast({ t: "delete", id }, () => true);
  }

  private async deleteFile(fileId: string) {
    const f = this.sql.exec<FileRow>("SELECT * FROM files WHERE id = ?", fileId).toArray()[0];
    if (!f) return;
    if (f.completed) await this.env.BUCKET.delete(fileId);
    else await this.env.BUCKET.resumeMultipartUpload(fileId, f.upload_id).abort().catch(() => {});
    this.sql.exec("DELETE FROM file_parts WHERE file_id = ?", fileId);
    this.sql.exec("DELETE FROM files WHERE id = ?", fileId);
  }

  private async files(req: Request, p: string[], m: string): Promise<Response> {
    // POST /api/files {size}
    if (m === "POST" && p.length === 2) {
      const b = (await req.json().catch(() => ({}))) as { size?: number };
      if (!Number.isInteger(b.size) || b.size! <= 0 || b.size! > MAX_FILE) return err(400, "bad size");
      const id = randomId(16);
      const up = await this.env.BUCKET.createMultipartUpload(id, { httpMetadata: { contentType: "application/octet-stream" } });
      this.sql.exec("INSERT INTO files (id, upload_id, size, created) VALUES (?, ?, ?, ?)", id, up.uploadId, b.size!, Date.now());
      return json({ fileId: id }, 201);
    }
    const f = p[2] ? this.sql.exec<FileRow>("SELECT * FROM files WHERE id = ?", p[2]).toArray()[0] : undefined;
    if (!f) return err(404, "not found");

    // PUT /api/files/:id/parts/:n
    if (m === "PUT" && p[3] === "parts" && p[4]) {
      if (f.completed) return err(409, "already completed");
      const n = Number(p[4]);
      if (!Number.isInteger(n) || n < 1 || n > 10000) return err(400, "bad part number");
      const len = Number(req.headers.get("Content-Length"));
      if (!len || len > MAX_PART || !req.body) return err(400, "bad part size");
      const part = await this.env.BUCKET.resumeMultipartUpload(f.id, f.upload_id).uploadPart(n, req.body);
      this.sql.exec("INSERT OR REPLACE INTO file_parts (file_id, n, etag) VALUES (?, ?, ?)", f.id, n, part.etag);
      return json({ ok: true, n });
    }

    // POST /api/files/:id/complete
    if (m === "POST" && p[3] === "complete") {
      if (f.completed) return json({ ok: true });
      const parts = this.sql
        .exec<{ n: number; etag: string }>("SELECT n, etag FROM file_parts WHERE file_id = ? ORDER BY n", f.id)
        .toArray();
      if (!parts.length || parts.some((x, i) => x.n !== i + 1)) return err(400, "missing parts");
      const obj = await this.env.BUCKET.resumeMultipartUpload(f.id, f.upload_id)
        .complete(parts.map((x) => ({ partNumber: x.n, etag: x.etag })));
      if (obj.size !== f.size) {
        await this.deleteFile(f.id);
        return err(400, `size mismatch: expected ${f.size}, got ${obj.size}`);
      }
      this.sql.exec("UPDATE files SET completed = 1 WHERE id = ?", f.id);
      this.sql.exec("DELETE FROM file_parts WHERE file_id = ?", f.id);
      return json({ ok: true });
    }

    // GET /api/files/:id
    if (m === "GET" && p.length === 3) {
      if (!f.completed) return err(409, "upload incomplete");
      const obj = await this.env.BUCKET.get(f.id, { range: req.headers });
      if (!obj) return err(404, "gone");
      const headers = new Headers({ "Content-Type": "application/octet-stream", "Accept-Ranges": "bytes", ETag: obj.httpEtag });
      if (obj.range && "offset" in obj.range) {
        const start = obj.range.offset ?? 0;
        const len = obj.range.length ?? obj.size - start;
        headers.set("Content-Range", `bytes ${start}-${start + len - 1}/${obj.size}`);
        headers.set("Content-Length", String(len));
        return new Response(obj.body, { status: 206, headers });
      }
      headers.set("Content-Length", String(obj.size));
      return new Response(obj.body, { headers });
    }

    // DELETE /api/files/:id (abort an upload)
    if (m === "DELETE" && p.length === 3) {
      await this.deleteFile(f.id);
      return json({ ok: true });
    }
    return err(404, "not found");
  }

  async alarm() {
    const now = Date.now();
    const expired = this.sql.exec<{ id: string }>("SELECT id FROM pushes WHERE created < ?", now - this.retentionMs).toArray();
    for (const { id } of expired) await this.deletePush(id);
    // Orphans: incomplete uploads past grace, and completed files never attached to a push.
    const orphans = this.sql.exec<{ id: string }>(
      `SELECT id FROM files WHERE created < ? AND (completed = 0 OR id NOT IN (SELECT file_id FROM pushes WHERE file_id IS NOT NULL))`,
      now - UPLOAD_GRACE_MS,
    ).toArray();
    for (const { id } of orphans) await this.deleteFile(id);
    await this.ctx.storage.setAlarm(now + HOUR);
  }

  async webSocketMessage() { /* clients only send "ping" (auto-responded) */ }
  async webSocketClose(ws: WebSocket, code: number) {
    try { ws.close(code, "bye"); } catch { /* already closed */ }
  }
}

