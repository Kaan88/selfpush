// The relay itself: every route and rule, independent of where it runs. src/hub.ts runs it as a Cloudflare
// Durable Object (SQLite, R2, hibernating WebSockets); src/node/ runs it as a plain Node server (SQLite, files on disk).
import { verifySso } from "./oidc.ts";
import { sendFcm } from "./fcm.ts";
import { sendWebPush, createVapid, loadVapid, type Vapid } from "./webpush.ts";

/** The part of SQLite the relay uses: Cloudflare's SqlStorage.exec, which src/node/sqlite.ts mirrors. */
export interface SqlCursor<T> { toArray(): T[]; one(): T; readonly rowsWritten: number }
export interface Sql { exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]): SqlCursor<T> }

/** Encrypted file blobs, uploaded in numbered parts (R2 multipart, or files on disk). */
export interface Blobs {
  /** Starts an upload and returns its upload id. */
  create(id: string): Promise<string>;
  /** Stores part n and returns its etag. */
  putPart(id: string, uploadId: string, n: number, body: ReadableStream<Uint8Array>): Promise<string>;
  /** Joins the parts in order and returns the size of the whole file. */
  complete(id: string, uploadId: string, parts: { n: number; etag: string }[]): Promise<number>;
  abort(id: string, uploadId: string): Promise<void>;
  /** The whole file, or the part a Range header asks for (`range` is set only then). */
  get(id: string, headers: Headers): Promise<{ body: ReadableStream<Uint8Array>; size: number; etag: string; range?: { offset: number; length: number } } | null>;
  delete(id: string): Promise<void>;
}

/** An open WebSocket of a signed-in device. */
export interface Peer { readonly device: string; send(data: string): void; close(code: number, reason: string): void }

export interface Platform {
  sql: Sql;
  blobs: Blobs;
  /** Every open WebSocket. */
  peers(): Peer[];
  /** Keeps work (wake-ups) running after the response went out. */
  waitUntil(p: Promise<unknown>): void;
}

export interface RelayConfig {
  RETENTION_DAYS: string;
  OIDC_ISSUER: string;
  ALLOWED_EMAIL: string;
  FCM_SERVICE_ACCOUNT?: string;
}

const MAX_ENVELOPE = 64 * 1024;
const MAX_FILE = 4 * 1024 ** 3; // 4 GiB
const MAX_PART = 64 * 1024 * 1024;
const UPLOAD_GRACE_MS = 24 * 3600 * 1000;
export const HOUR = 3600 * 1000;
const PAIR_TTL = 5 * 60 * 1000;
const MAX_OPEN_PAIRS = 5;
/** A rotation names at most one box per remaining device; more than this is a malformed request. */
const MAX_KEY_BOXES = 100;

type Device = { id: string; name: string; kind: string; fcm_token: string | null; up_sub: string | null; created: number };
type WebPushSub = { endpoint: string; p256dh: string; auth: string };
type Push = { id: string; created: number; sender: string; target: string | null; envelope: string; file_id: string | null };
type FileRow = { id: string; upload_id: string; size: number; completed: number; created: number };
type PairState = "waiting" | "accepted" | "revealed" | "done";
type PairRequest = {
  id: string; name: string; created: number; expires: number; state: PairState; commitment: string;
  approverPub: string | null; newPub: string | null; box: string | null;
};
type Wake = { pushId: string } | { t: "pair"; id: string } | { t: "key" };
type KeyBox = { device: string; epub: string; box: string; mac: string };
const pairActions = {
  accept: { from: "waiting", to: "accepted", column: "approverPub" },
  reveal: { from: "accepted", to: "revealed", column: "newPub" },
  key: { from: "revealed", to: "done", column: "box" },
} as const;

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
const err = (status: number, msg: string) => json({ error: msg }, status);

function b64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function randomId(bytes = 16): string {
  return b64url(crypto.getRandomValues(new Uint8Array(bytes)));
}
function pairBytes(value: unknown, size: number): Uint8Array<ArrayBuffer> | undefined {
  if (typeof value !== "string" || value.length !== Math.ceil(size * 4 / 3) || !/^[\w-]+$/.test(value)) return;
  const bytes = new Uint8Array(Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0)));
  if (b64url(bytes) === value) return bytes;
}
async function validPub(value: unknown): Promise<boolean> {
  const bytes = pairBytes(value, 65);
  if (!bytes || bytes[0] !== 4) return false;
  try { await crypto.subtle.importKey("raw", bytes, { name: "ECDH", namedCurve: "P-256" }, false, []); return true; }
  catch { return false; }
}
async function sha256(s: string): Promise<string> {
  const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(h)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

export class Relay {
  private sql: Sql;
  private blobs: Blobs;
  private platform: Platform;
  private env: RelayConfig;

  constructor(platform: Platform, env: RelayConfig) {
    this.platform = platform;
    this.env = env;
    this.sql = platform.sql;
    this.blobs = platform.blobs;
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
      CREATE TABLE IF NOT EXISTS pairing_requests (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, created INTEGER NOT NULL, expires INTEGER NOT NULL,
        state TEXT NOT NULL, commitment TEXT NOT NULL, approverPub TEXT, newPub TEXT, box TEXT
      );
    `);
    this.sql.exec("CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
    // v2: Web Push subscription (JSON {endpoint, p256dh, auth}): Google push or UnifiedPush
    if (!this.sql.exec("SELECT 1 FROM pragma_table_info('devices') WHERE name = 'up_sub'").toArray().length) {
      this.sql.exec("ALTER TABLE devices ADD COLUMN up_sub TEXT");
    }
    // v3: device key for key rotation (docs/key-rotation.md) and the sealed new keys waiting for each device
    if (!this.sql.exec("SELECT 1 FROM pragma_table_info('devices') WHERE name = 'key_pub'").toArray().length) {
      this.sql.exec("ALTER TABLE devices ADD COLUMN key_pub TEXT");
      this.sql.exec("ALTER TABLE devices ADD COLUMN key_id TEXT");
      this.sql.exec("ALTER TABLE devices ADD COLUMN key_mac TEXT");
    }
    this.sql.exec(`CREATE TABLE IF NOT EXISTS key_boxes (rid TEXT NOT NULL, device TEXT NOT NULL, sender TEXT NOT NULL,
      created INTEGER NOT NULL, old_key_id TEXT NOT NULL, new_key_id TEXT NOT NULL, epub TEXT NOT NULL, box TEXT NOT NULL,
      mac TEXT NOT NULL, PRIMARY KEY (rid, device))`);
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

  /** The device a WebSocket upgrade belongs to: its token comes as the "auth.<token>" subprotocol. */
  async socketDevice(req: Request): Promise<string | null> {
    const protos = (req.headers.get("Sec-WebSocket-Protocol") ?? "").split(",").map((s) => s.trim());
    const tok = protos.find((s) => s.startsWith("auth."))?.slice(5);
    return tok ? (await this.auth(req, tok))?.id ?? null : null;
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

    // --- websocket: the upgrade itself belongs to the platform (see socketDevice) ---
    if (url.pathname === "/ws") return err(426, "expected websocket");

    const dev = await this.auth(req);
    if (!dev) return err(401, "unauthorized");

    if (p[0] === "api" && p[1] === "pair") {
      const response = await this.pair(req, p);
      response.headers.set("Cache-Control", "no-store");
      return response;
    }

    // --- devices ---
    if (p[1] === "devices") {
      if (m === "GET" && p.length === 2) {
        return json(this.sql.exec("SELECT id, name, kind, created, key_pub AS keyPub, key_id AS keyId, key_mac AS keyMac FROM devices ORDER BY created").toArray());
      }
      if (m === "PATCH" && p[2] === "me") {
        const b = (await req.json()) as {
          name?: string; fcmToken?: string | null; webPush?: WebPushSub | null; unifiedPush?: WebPushSub | null;
          deviceKey?: { pub?: string; keyId?: string; mac?: string } | null;
        };
        const dk = b.deviceKey;
        if (dk !== undefined && dk !== null) {
          if (!(await validPub(dk.pub)) || !pairBytes(dk.keyId, 8) || !pairBytes(dk.mac, 32)) return err(400, "bad deviceKey");
        }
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
        if (dk !== undefined) {
          this.sql.exec("UPDATE devices SET key_pub = ?, key_id = ?, key_mac = ? WHERE id = ?", dk?.pub ?? null, dk?.keyId ?? null, dk?.mac ?? null, dev.id);
        }
        return json({ ok: true });
      }
      if (m === "DELETE" && p[2]) {
        const id = p[2] === "me" ? dev.id : p[2];
        this.sql.exec("DELETE FROM devices WHERE id = ?", id);
        this.sql.exec("DELETE FROM key_boxes WHERE device = ?", id);
        for (const peer of this.platform.peers()) if (peer.device === id) peer.close(4001, "revoked");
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

    // --- key rotation ---
    if (p[1] === "keys") return this.keys(req, p, m, dev);

    // --- files (chunked upload) ---
    if (p[1] === "files") return this.files(req, p, m);

    return err(404, "not found");
  }

  private async register(req: Request): Promise<Response> {
    const b = (await req.json().catch(() => ({}))) as { ssoAccessToken?: string; name?: string; kind?: string };
    if (!b.ssoAccessToken || typeof b.name !== "string" || !b.name.trim() || (b.kind !== "browser" && b.kind !== "android")) return err(400, "bad request");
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
      // Deleting a push deletes its file, so two pushes sharing one file would delete it for each other.
      const prior = this.sql.exec<Push>("SELECT * FROM pushes WHERE file_id = ?", b.fileId).toArray()[0];
      if (prior) {
        // The same sender posting again is a retry whose first response was lost: answer with the push it made.
        // A different target is not a retry: the file can only belong to one push.
        if (prior.sender === dev.id && prior.target === target) return json(prior, 200);
        return err(409, "file already attached to a push");
      }
    }
    const push: Push = { id: randomId(12), created: this.nextCreated(), sender: dev.id, target, envelope: b.envelope, file_id: b.fileId ?? null };
    this.sql.exec(
      "INSERT INTO pushes (id, created, sender, target, envelope, file_id) VALUES (?, ?, ?, ?, ?, ?)",
      push.id, push.created, push.sender, push.target, push.envelope, push.file_id,
    );
    this.broadcast({ t: "push", push }, (devId) => devId !== dev.id && (!target || devId === target));
    this.platform.waitUntil(this.notifyAndroid({ pushId: push.id }, push.sender, push.target));
    return json(push, 201);
  }

  /**
   * Key rotation (docs/key-rotation.md). The relay only stores sealed boxes; it can't read the key or forge a box,
   * because each box is MACed under the old shared key.
   */
  private async keys(req: Request, p: string[], m: string, dev: Device): Promise<Response> {
    if (m === "GET" && p.length === 2) {
      return json(this.sql.exec(
        `SELECT rid, sender, created, old_key_id AS oldKeyId, new_key_id AS newKeyId, epub, box, mac
         FROM key_boxes WHERE device = ? ORDER BY created`, dev.id).toArray());
    }
    if (m === "DELETE" && p.length === 3) {
      this.sql.exec("DELETE FROM key_boxes WHERE rid = ? AND device = ?", p[2], dev.id);
      return json({ ok: true });
    }
    if (m !== "POST" || p.length !== 2) return err(404, "not found");
    const b = (await req.json().catch(() => null)) as { rid?: string; oldKeyId?: string; newKeyId?: string; boxes?: KeyBox[] } | null;
    if (!pairBytes(b?.rid, 16) || !pairBytes(b?.oldKeyId, 8) || !pairBytes(b?.newKeyId, 8) || !Array.isArray(b?.boxes) || !b.boxes.length) {
      return err(400, "bad rotation");
    }
    if (b.boxes.length > MAX_KEY_BOXES) return err(400, "too many boxes");
    const devices = new Set(this.sql.exec<{ id: string }>("SELECT id FROM devices").toArray().map((d) => d.id));
    const seen = new Set<string>();
    for (const x of b.boxes) {
      if (typeof x?.device !== "string" || !devices.has(x.device) || seen.has(x.device)) return err(400, "bad box device");
      if (!(await validPub(x.epub)) || !pairBytes(x.box, 60) || !pairBytes(x.mac, 32)) return err(400, "bad box");
      seen.add(x.device);
    }
    if (this.sql.exec("SELECT 1 FROM key_boxes WHERE rid = ?", b.rid!).toArray().length) return err(409, "rotation already exists");
    const created = Date.now();
    for (const x of b.boxes) {
      this.sql.exec(
        "INSERT INTO key_boxes (rid, device, sender, created, old_key_id, new_key_id, epub, box, mac) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        b.rid!, x.device, dev.id, created, b.oldKeyId!, b.newKeyId!, x.epub, x.box, x.mac,
      );
    }
    this.broadcast({ t: "key" }, (id) => seen.has(id) && id !== dev.id);
    this.platform.waitUntil(this.notifyAndroid({ t: "key" }, dev.id));
    return json({ ok: true }, 201);
  }

  private purgePairs(now: number) {
    this.sql.exec("DELETE FROM pairing_requests WHERE expires <= ?", now);
  }

  private wakePair(id: string) {
    const wake = { t: "pair", id } as const;
    this.broadcast(wake, () => true);
    this.platform.waitUntil(this.notifyAndroid(wake));
  }

  private async pair(req: Request, p: string[]): Promise<Response> {
    this.purgePairs(Date.now());
    const m = req.method;
    if (p.length === 2 && m === "GET") {
      const requests = this.sql.exec("SELECT id, name, created, expires, state FROM pairing_requests ORDER BY created").toArray();
      return json({ requests });
    }
    if (p.length === 2 && m === "POST") {
      const b = (await req.json().catch(() => null)) as { commit?: string; name?: string } | null;
      if (!pairBytes(b?.commit, 32) || typeof b?.name !== "string" || !b.name.trim()) return err(400, "bad pairing request");
      const created = Date.now();
      this.purgePairs(created);
      const open = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM pairing_requests WHERE state != 'done'").one().n;
      if (open >= MAX_OPEN_PAIRS) return err(409, "too many open pairing requests");
      const id = randomId();
      const expires = created + PAIR_TTL;
      this.sql.exec(
        "INSERT INTO pairing_requests (id, name, created, expires, state, commitment) VALUES (?, ?, ?, ?, 'waiting', ?)",
        id, b.name, created, expires, b.commit!,
      );
      this.wakePair(id);
      return json({ id, expires }, 201);
    }

    const id = p[2];
    const row = id && this.sql.exec<PairRequest>("SELECT * FROM pairing_requests WHERE id = ?", id).toArray()[0];
    if (!row) return err(404, "not found");
    if (p.length === 3 && m === "GET") {
      const { state, name, commitment, approverPub, newPub, box, expires } = row;
      return json({ id, state, name, commit: commitment, approverPub: approverPub ?? undefined,
        newPub: newPub ?? undefined, box: box ?? undefined, expires });
    }
    if (p.length === 3 && m === "DELETE") {
      this.sql.exec("DELETE FROM pairing_requests WHERE id = ?", id);
      this.wakePair(id);
      return json({ ok: true });
    }
    const action = p[3];
    if (m !== "POST" || p.length !== 4 || (action !== "accept" && action !== "reveal" && action !== "key")) return err(404, "not found");
    const { from, to, column } = pairActions[action];
    if (row.state !== from) return err(409, "invalid pairing state");
    const b = (await req.json().catch(() => null)) as { pub?: string; box?: string } | null;
    const value = action === "key" ? b?.box : b?.pub;
    const bytes = pairBytes(value, action === "key" ? 60 : 65);
    if (!bytes) return err(400, "bad pairing payload");
    if (action !== "key") {
      if (bytes[0] !== 4) return err(400, "bad public key");
      try { await crypto.subtle.importKey("raw", bytes, { name: "ECDH", namedCurve: "P-256" }, false, []); }
      catch { return err(400, "bad public key"); }
    }
    if (action === "reveal" && b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))) !== row.commitment) {
      return err(400, "public key does not match commitment");
    }
    const changed = this.sql.exec(
      `UPDATE pairing_requests SET state = ?, ${column} = ? WHERE id = ? AND state = ? AND expires > ?`,
      to, value!, id, from, Date.now(),
    ).rowsWritten;
    if (!changed) {
      const active = this.sql.exec("SELECT 1 FROM pairing_requests WHERE id = ? AND expires > ?", id, Date.now()).toArray().length;
      return active ? err(409, "invalid pairing state") : err(404, "not found");
    }
    this.wakePair(id);
    return json({ ok: true });
  }

  /** Strictly increasing ms timestamps, so "?since=<created>" catch-up never skips a push. */
  private nextCreated(): number {
    const last = this.sql.exec<{ m: number | null }>("SELECT MAX(created) AS m FROM pushes").one().m ?? 0;
    return Math.max(Date.now(), last + 1);
  }

  private async notifyAndroid(wake: Wake, sender: string | null = null, target: string | null = null) {
    const sa = this.env.FCM_SERVICE_ACCOUNT;
    const targets = this.sql
      .exec<Device>("SELECT id, fcm_token, up_sub FROM devices WHERE kind = 'android' AND (fcm_token IS NOT NULL OR up_sub IS NOT NULL) AND (? IS NULL OR id != ?) AND (? IS NULL OR id = ?)", sender, sender, target, target)
      .toArray();
    await Promise.all(targets.map(async (d) => {
      try {
        // Web Push (Google push without Firebase, or UnifiedPush) wins over a custom-build FCM token.
        if (d.up_sub) {
          if (!(await sendWebPush(d.up_sub, wake, await this.getVapid(), this.vapidSubject))) this.sql.exec("UPDATE devices SET up_sub = NULL WHERE id = ? AND up_sub = ?", d.id, d.up_sub);
        } else if (d.fcm_token && sa) {
          if (!(await sendFcm(sa, d.fcm_token, wake))) this.sql.exec("UPDATE devices SET fcm_token = NULL WHERE id = ? AND fcm_token = ?", d.id, d.fcm_token);
        }
      } catch (e) {
        console.error("wake", d.id, e);
      }
    }));
  }

  private broadcast(msg: unknown, filter: (deviceId: string) => boolean) {
    const data = JSON.stringify(msg);
    for (const peer of this.platform.peers()) {
      if (filter(peer.device)) {
        try { peer.send(data); } catch { /* closed */ }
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
    if (f.completed) await this.blobs.delete(fileId);
    else await this.blobs.abort(fileId, f.upload_id).catch(() => {});
    this.sql.exec("DELETE FROM file_parts WHERE file_id = ?", fileId);
    this.sql.exec("DELETE FROM files WHERE id = ?", fileId);
  }

  private async files(req: Request, p: string[], m: string): Promise<Response> {
    // POST /api/files {size}
    if (m === "POST" && p.length === 2) {
      const b = (await req.json().catch(() => ({}))) as { size?: number };
      if (!Number.isInteger(b.size) || b.size! <= 0 || b.size! > MAX_FILE) return err(400, "bad size");
      const id = randomId(16);
      const uploadId = await this.blobs.create(id);
      this.sql.exec("INSERT INTO files (id, upload_id, size, created) VALUES (?, ?, ?, ?)", id, uploadId, b.size!, Date.now());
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
      const etag = await this.blobs.putPart(f.id, f.upload_id, n, req.body);
      this.sql.exec("INSERT OR REPLACE INTO file_parts (file_id, n, etag) VALUES (?, ?, ?)", f.id, n, etag);
      return json({ ok: true, n });
    }

    // GET /api/files/:id/parts: what an interrupted upload already has, so it can send only the rest.
    if (m === "GET" && p[3] === "parts" && p.length === 4) {
      const parts = f.completed ? [] : this.sql
        .exec<{ n: number }>("SELECT n FROM file_parts WHERE file_id = ? ORDER BY n", f.id).toArray().map((x) => x.n);
      return json({ size: f.size, completed: !!f.completed, parts });
    }

    // POST /api/files/:id/complete
    if (m === "POST" && p[3] === "complete") {
      if (f.completed) return json({ ok: true });
      const parts = this.sql
        .exec<{ n: number; etag: string }>("SELECT n, etag FROM file_parts WHERE file_id = ? ORDER BY n", f.id)
        .toArray();
      if (!parts.length || parts.some((x, i) => x.n !== i + 1)) return err(400, "missing parts");
      const size = await this.blobs.complete(f.id, f.upload_id, parts);
      if (size !== f.size) {
        // The parts are already joined into the finished object, which an abort no longer removes.
        await this.blobs.delete(f.id).catch(() => {});
        await this.deleteFile(f.id);
        return err(400, `size mismatch: expected ${f.size}, got ${size}`);
      }
      this.sql.exec("UPDATE files SET completed = 1 WHERE id = ?", f.id);
      this.sql.exec("DELETE FROM file_parts WHERE file_id = ?", f.id);
      return json({ ok: true });
    }

    // GET /api/files/:id
    if (m === "GET" && p.length === 3) {
      if (!f.completed) return err(409, "upload incomplete");
      const obj = await this.blobs.get(f.id, req.headers);
      if (!obj) return err(404, "gone");
      const headers = new Headers({ "Content-Type": "application/octet-stream", "Accept-Ranges": "bytes", ETag: obj.etag });
      // R2 can report a range for a plain GET too; only a request with Range gets 206.
      if (req.headers.has("Range") && obj.range) {
        const start = obj.range.offset;
        const len = obj.range.length;
        headers.set("Content-Range", `bytes ${start}-${start + len - 1}/${obj.size}`);
        headers.set("Content-Length", String(len));
        return new Response(obj.body, { status: 206, headers });
      }
      headers.set("Content-Length", String(obj.size));
      return new Response(obj.body, { headers });
    }

    // DELETE /api/files/:id (abort an upload). A file that belongs to a push goes with DELETE /api/pushes/:id.
    if (m === "DELETE" && p.length === 3) {
      if (this.sql.exec("SELECT 1 FROM pushes WHERE file_id = ?", f.id).toArray().length) return err(409, "file belongs to a push");
      await this.deleteFile(f.id);
      return json({ ok: true });
    }
    return err(404, "not found");
  }

  /** The retention job. The platform runs it every hour. */
  async alarm() {
    const now = Date.now();
    this.purgePairs(now);
    const expired = this.sql.exec<{ id: string }>("SELECT id FROM pushes WHERE created < ?", now - this.retentionMs).toArray();
    for (const { id } of expired) await this.deletePush(id);
    // Orphans: incomplete uploads past grace, and completed files never attached to a push.
    const orphans = this.sql.exec<{ id: string }>(
      `SELECT id FROM files WHERE created < ? AND (completed = 0 OR id NOT IN (SELECT file_id FROM pushes WHERE file_id IS NOT NULL))`,
      now - UPLOAD_GRACE_MS,
    ).toArray();
    for (const { id } of orphans) await this.deleteFile(id);
    this.sql.exec("DELETE FROM key_boxes WHERE created < ?", now - this.retentionMs);
  }
}

