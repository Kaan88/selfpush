// OIDC login: discovery, dynamic client registration (RFC 7591), auth code + PKCE.
import { b64urlEncode } from "../../spec/crypto.ts";
import { ext, browserName } from "./platform.ts";
import { getSettings, updateSettings } from "./store.ts";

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

export async function clientIdFor(d: Discovery): Promise<string> {
  const s = await getSettings();
  if (s.manualClientId) return s.manualClientId;
  const cached = s.clientIds?.[d.issuer];
  if (cached) return cached;
  if (!d.registration_endpoint) {
    throw new Error("This login provider has no dynamic client registration. Create a public client with the redirect URL shown below and enter its client ID.");
  }
  const r = await fetch(d.registration_endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: `selfpush (${browserName()})`,
      redirect_uris: [redirectUrl()],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code"],
      response_types: ["code"],
    }),
  });
  if (!r.ok) throw new Error(`Client registration failed (${r.status}). Enter a client ID manually.`);
  const { client_id } = (await r.json()) as { client_id?: string };
  if (!client_id) throw new Error("Client registration returned no client_id.");
  await updateSettings({ clientIds: { ...(s.clientIds ?? {}), [d.issuer]: client_id } });
  return client_id;
}

async function sha256b64url(s: string): Promise<string> {
  return b64urlEncode(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))));
}

/** Runs the interactive login and returns the SSO access token. */
export async function login(d: Discovery): Promise<string> {
  const clientId = await clientIdFor(d);
  const redirect = redirectUrl();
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

  const result = await ext.identity.launchWebAuthFlow({ url: auth.toString(), interactive: true });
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
      if (s.clientIds?.[d.issuer] === clientId) {
        const ids = { ...s.clientIds }; delete ids[d.issuer];
        await updateSettings({ clientIds: ids });
      }
    }
    throw new Error(`Token exchange failed (${r.status}).`);
  }
  const tok = (await r.json()) as { access_token?: string };
  if (!tok.access_token) throw new Error("Token exchange returned no access_token.");
  return tok.access_token;
}
