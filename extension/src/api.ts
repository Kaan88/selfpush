import { clearCredentials, type Push, type Settings } from "./store.ts";

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

export interface Device {
  id: string; name: string; kind: "browser" | "android"; created: number;
  keyPub?: string | null; keyId?: string | null; keyMac?: string | null; // device key for key rotation
}
export interface PairSummary {
  id: string; name: string; created: number; expires: number;
  state: "waiting" | "accepted" | "revealed" | "done";
}
export type PairRequest = Omit<PairSummary, "created"> & {
  commit: string; approverPub?: string; newPub?: string; box?: string;
};

const pairPath = (id: string) => `/api/pair/${encodeURIComponent(id)}`;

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
  relay: string;
  private token: string;
  constructor(relay: string, token: string) { this.relay = relay; this.token = token; }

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
  pairRequests() { return this.json<{ requests: PairSummary[] }>("GET", "/api/pair"); }
  createPair(commit: string, name: string) { return this.json<{ id: string; expires: number }>("POST", "/api/pair", { commit, name }); }
  getPair(id: string) { return this.json<PairRequest>("GET", pairPath(id)); }
  changePair(id: string, action: "accept" | "reveal" | "key", value: string) {
    return this.req("POST", `${pairPath(id)}/${action}`, action === "key" ? { box: value } : { pub: value });
  }
  async deletePair(id: string) {
    try { await this.req("DELETE", pairPath(id)); }
    catch (e) { if (!(e instanceof HttpError && e.status === 404)) throw e; }
  }
  revokeDevice(id: string) { return this.json("DELETE", `/api/devices/${encodeURIComponent(id)}`); }
  pushesSince(since: number) { return this.json<Push[]>("GET", `/api/pushes?since=${since}`); }
  push(id: string) { return this.json<Push>("GET", `/api/pushes/${encodeURIComponent(id)}`); }
  createPush(envelope: string, target: string | null, fileId?: string) {
    return this.json<Push>("POST", "/api/pushes", { envelope, target, ...(fileId ? { fileId } : {}) });
  }
  deletePush(id: string) { return this.json("DELETE", `/api/pushes/${encodeURIComponent(id)}`); }
  createFile(size: number) { return this.json<{ fileId: string }>("POST", "/api/files", { size }); }
  putPart(fileId: string, n: number, data: Uint8Array) {
    return this.req("PUT", `/api/files/${encodeURIComponent(fileId)}/parts/${n}`, data, { "Content-Type": "application/octet-stream" });
  }
  fileParts(fileId: string) {
    return this.json<{ size: number; completed: boolean; parts: number[] }>("GET", `/api/files/${encodeURIComponent(fileId)}/parts`);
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
