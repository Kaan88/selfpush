// OIDC login: discovery, dynamic client registration (RFC 7591), auth code + PKCE.
import { b64urlEncode } from "../../spec/crypto.ts";
import { ext, browserName } from "./platform.ts";
import { getSettings, updateSettings, type OidcClient, type RedirectMode } from "./store.ts";

export interface Discovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint?: string;
}

export function redirectUrl(): string {
  return ext.identity.getRedirectURL();
}

export async function discover(issuer: string): Promise<Discovery> {
  const r = await fetch(issuer.replace(/\/+$/, "") + "/.well-known/openid-configuration");
  if (!r.ok) throw new Error(`OIDC discovery failed (${r.status})`);
  return r.json();
}

/** Origins the extension must be allowed to talk to for this issuer. */
export function originsOf(...urls: (string | undefined)[]): string[] {
  const set = new Set<string>();
  for (const u of urls) if (u) set.add(new URL(u).origin + "/*");
  return [...set];
}

export const LOOPBACK_REDIRECT = "http://127.0.0.1/selfpush-oauth";
export const LOOPBACK_ORIGIN = "http://127.0.0.1/*";

export function redirectFor(mode: RedirectMode): string {
  return mode === "loopback" ? LOOPBACK_REDIRECT : redirectUrl();
}

async function register(d: Discovery, mode: RedirectMode): Promise<Response> {
  return fetch(d.registration_endpoint!, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: `selfpush (${browserName()})`,
      redirect_uris: [redirectFor(mode)],
      token_endpoint_auth_method: "none",
      // Some providers (Stalwart) require refresh_token in grant_types even if unused.
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  });
}

/** The cached/registered client for this issuer, or the manual one. */
export async function clientFor(d: Discovery): Promise<OidcClient> {
  const s = await getSettings();
  if (s.manualClientId) return { id: s.manualClientId, mode: s.manualLoopback ? "loopback" : "identity" };
  const cached = s.clients?.[d.issuer];
  if (cached) return cached;
  if (!d.registration_endpoint) {
    throw new Error("This login provider has no dynamic client registration. Create a public client with one of the redirect URLs shown below and enter its client ID.");
  }
  let mode: RedirectMode = "identity";
  let r = await register(d, mode);
  if (r.status === 400) {
    const e = (await r.clone().json().catch(() => ({}))) as { error?: string };
    if (e.error === "invalid_redirect_uri") {
      // RFC 8252 native-app rules: https redirects refused, loopback allowed.
      mode = "loopback";
      r = await register(d, mode);
    }
  }
  if (!r.ok) {
    const e = (await r.json().catch(() => ({}))) as { error?: string; error_description?: string };
    throw new Error(`Client registration failed (${r.status}${e.error ? `: ${e.error_description ?? e.error}` : ""}). Enter a client ID manually.`);
  }
  const { client_id } = (await r.json()) as { client_id?: string };
  if (!client_id) throw new Error("Client registration returned no client_id.");
  const client = { id: client_id, mode };
  await updateSettings({ clients: { ...(s.clients ?? {}), [d.issuer]: client } });
  return client;
}

/** Whether login may need the loopback permission (unknown until registration). */
export async function mayNeedLoopback(issuer: string): Promise<boolean> {
  const s = await getSettings();
  if (s.manualClientId) return !!s.manualLoopback;
  return s.clients?.[issuer]?.mode !== "identity";
}

/** Opens the authorization URL in a normal tab and waits for the loopback redirect. */
function loopbackFlow(authUrl: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let tabId: number | undefined;
    const done = (fn: () => void) => {
      ext.tabs.onUpdated.removeListener(onUpdated);
      ext.tabs.onRemoved.removeListener(onRemoved);
      fn();
    };
    // Needs host permission for http://127.0.0.1/* to see the URL (no "tabs" permission).
    const onUpdated = (id: number, info: { url?: string }, tab: chrome.tabs.Tab) => {
      const url = info.url ?? tab.url ?? tab.pendingUrl;
      if (id !== tabId || !url?.startsWith(LOOPBACK_REDIRECT)) return;
      done(() => resolve(url));
      void ext.tabs.remove(id).catch(() => {});
    };
    const onRemoved = (id: number) => { if (id === tabId) done(() => reject(new Error("Login was cancelled."))); };
    ext.tabs.onUpdated.addListener(onUpdated);
    ext.tabs.onRemoved.addListener(onRemoved);
    ext.tabs.create({ url: authUrl }).then((t) => { tabId = t.id; }, (e) => done(() => reject(e)));
  });
}

async function sha256b64url(s: string): Promise<string> {
  return b64urlEncode(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))));
}

/** Runs the interactive login and returns the SSO access token. */
export async function login(d: Discovery): Promise<string> {
  const client = await clientFor(d);
  const clientId = client.id;
  const redirect = redirectFor(client.mode);
  const verifier = b64urlEncode(crypto.getRandomValues(new Uint8Array(32)));
  const state = b64urlEncode(crypto.getRandomValues(new Uint8Array(16)));
  const auth = new URL(d.authorization_endpoint);
  auth.searchParams.set("response_type", "code");
  auth.searchParams.set("client_id", clientId);
  auth.searchParams.set("redirect_uri", redirect);
  auth.searchParams.set("scope", "openid");
  auth.searchParams.set("state", state);
  auth.searchParams.set("code_challenge", await sha256b64url(verifier));
  auth.searchParams.set("code_challenge_method", "S256");

  const result = client.mode === "loopback"
    ? await loopbackFlow(auth.toString())
    : await ext.identity.launchWebAuthFlow({ url: auth.toString(), interactive: true });
  if (!result) throw new Error("Login was cancelled.");
  const back = new URL(result);
  const params = back.searchParams.has("code") || back.searchParams.has("error") ? back.searchParams : new URLSearchParams(back.hash.slice(1));
  if (params.get("error")) throw new Error(`Login failed: ${params.get("error_description") ?? params.get("error")}`);
  if (params.get("state") !== state) throw new Error("Login failed: state mismatch.");
  const code = params.get("code");
  if (!code) throw new Error("Login failed: no authorization code.");

  const r = await fetch(d.token_endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirect, client_id: clientId, code_verifier: verifier }),
  });
  if (!r.ok) {
    if (r.status === 400 || r.status === 401) {
      // A stale dynamically registered client (e.g. deleted on the provider): forget it.
      const s = await getSettings();
      if (s.clients?.[d.issuer]?.id === clientId) {
        const ids = { ...s.clients }; delete ids[d.issuer];
        await updateSettings({ clients: ids });
      }
    }
    throw new Error(`Token exchange failed (${r.status}).`);
  }
  const tok = (await r.json()) as { access_token?: string };
  if (!tok.access_token) throw new Error("Token exchange returned no access_token.");
  return tok.access_token;
}
