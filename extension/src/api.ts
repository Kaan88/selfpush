import { clearCredentials, type Push, type Settings } from "./store.ts";

export class HttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

export interface Device { id: string; name: string; kind: "browser" | "android"; created: number }

export function normalizeRelay(input: string): string {
  let s = input.trim();
  if (!/^https?:\/\//i.test(s)) s = "https://" + s;
  const u = new URL(s);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && (u.hostname === "localhost" || u.hostname === "127.0.0.1"))) {
    throw new Error("The relay must use https://");
  }
  return u.origin + u.pathname.replace(/\/+$/, "");
}

export async function fetchConfig(relay: string): Promise<{ issuer: string; retentionDays: number }> {
  const r = await fetch(`${relay}/api/config`);
  if (!r.ok) throw new HttpError(r.status, `relay answered ${r.status}`);
  return r.json();
}

export async function registerDevice(relay: string, ssoAccessToken: string, name: string): Promise<{ id: string; token: string }> {
  const r = await fetch(`${relay}/api/devices`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ssoAccessToken, name, kind: "browser" }),
  });
  if (r.status === 403) throw new HttpError(403, "The relay rejected this login (account not in the allow-list).");
  if (!r.ok) throw new HttpError(r.status, `device registration failed (${r.status})`);
  return r.json();
}

export class Api {
  constructor(public relay: string, private token: string) {}

  static from(s: Settings): Api {
    if (!s.relay || !s.token) throw new Error("not signed in");
    return new Api(s.relay, s.token);
  }

  async req(method: string, path: string, body?: BodyInit | object, headers: Record<string, string> = {}): Promise<Response> {
    const h: Record<string, string> = { Authorization: `Bearer ${this.token}`, ...headers };
    let b: BodyInit | undefined;
    if (body instanceof Uint8Array || body instanceof Blob || body instanceof ArrayBuffer || typeof body === "string") b = body as BodyInit;
    else if (body !== undefined) { b = JSON.stringify(body); h["Content-Type"] = "application/json"; }
    const r = await fetch(this.relay + path, { method, headers: h, body: b });
    if (r.status === 401) {
      await clearCredentials("This browser was signed out or revoked.");
      throw new HttpError(401, "unauthorized");
    }
    if (!r.ok) {
      let msg = `${method} ${path} failed (${r.status})`;
      try { const j = await r.json(); if (j?.error) msg += `: ${j.error}`; } catch { /* not json */ }
      throw new HttpError(r.status, msg);
    }
    return r;
  }
  async json<T>(method: string, path: string, body?: object): Promise<T> {
    return (await this.req(method, path, body)).json() as Promise<T>;
  }

  devices() { return this.json<Device[]>("GET", "/api/devices"); }
  revokeDevice(id: string) { return this.json("DELETE", `/api/devices/${encodeURIComponent(id)}`); }
  pushesSince(since: number) { return this.json<Push[]>("GET", `/api/pushes?since=${since}`); }
  createPush(envelope: string, target: string | null, fileId?: string) {
    return this.json<Push>("POST", "/api/pushes", { envelope, target, ...(fileId ? { fileId } : {}) });
  }
  deletePush(id: string) { return this.json("DELETE", `/api/pushes/${encodeURIComponent(id)}`); }
  createFile(size: number) { return this.json<{ fileId: string }>("POST", "/api/files", { size }); }
  putPart(fileId: string, n: number, data: Uint8Array) {
    return this.req("PUT", `/api/files/${encodeURIComponent(fileId)}/parts/${n}`, data, { "Content-Type": "application/octet-stream" });
  }
  completeFile(fileId: string) { return this.json("POST", `/api/files/${encodeURIComponent(fileId)}/complete`, {}); }
  abortFile(fileId: string) { return this.json("DELETE", `/api/files/${encodeURIComponent(fileId)}`); }
  getFile(fileId: string) { return this.req("GET", `/api/files/${encodeURIComponent(fileId)}`); }

  wsUrl(): string {
    const u = new URL(this.relay);
    u.protocol = u.protocol === "http:" ? "ws:" : "wss:";
    u.pathname = u.pathname.replace(/\/+$/, "") + "/ws";
    return u.toString();
  }
  wsProtocols(): string[] { return ["pb", `auth.${this.token}`]; }
}
