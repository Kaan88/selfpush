// Web client login: OIDC authorization code + PKCE with a full-page redirect back to this page.
import { b64urlEncode } from "../../spec/crypto.ts";
import { registerDevice } from "../../extension/src/api.ts";
import { discover, type Discovery } from "../../extension/src/oidc.ts";
import { getSettings, updateSettings } from "../../extension/src/store.ts";
import { browserName } from "./platform.ts";

const PENDING = "selfpush:login";

interface Pending { state: string; verifier: string; clientId: string; redirect: string; tokenEndpoint: string; issuer: string; name: string }

/** This page without query or fragment: the redirect URI. */
export const redirectUri = () => location.origin + location.pathname;

async function sha256b64url(s: string): Promise<string> {
  return b64urlEncode(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))));
}

/** The client for this issuer: entered by hand, registered earlier, or registered now (RFC 7591). */
async function clientId(d: Discovery): Promise<string> {
  const s = await getSettings();
  if (s.manualClientId) return s.manualClientId;
  const cached = s.clients?.[d.issuer];
  if (cached) return cached.id;
  if (!d.registration_endpoint) throw new Error("This login provider has no dynamic client registration. Create a public client with this page's address as its redirect URL and enter its client ID.");
  const r = await fetch(d.registration_endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: `selfpush web (${browserName()})`,
      redirect_uris: [redirectUri()],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  });
  if (!r.ok) {
    const e = (await r.json().catch(() => ({}))) as { error?: string; error_description?: string };
    throw new Error(`Client registration failed (${r.status}${e.error ? `: ${e.error_description ?? e.error}` : ""}). Enter a client ID by hand.`);
  }
  const { client_id } = (await r.json()) as { client_id?: string };
  if (!client_id) throw new Error("Client registration returned no client_id.");
  await updateSettings({ clients: { ...(s.clients ?? {}), [d.issuer]: { id: client_id, mode: "identity" } } });
  return client_id;
}

/** Leaves the page for the login provider; finishLogin() completes it when the provider sends us back. */
export async function startLogin(name: string): Promise<never> {
  const s = await getSettings();
  if (!s.issuer) throw new Error("Connect to a relay first.");
  const d = await discover(s.issuer);
  const id = await clientId(d);
  const p: Pending = {
    state: b64urlEncode(crypto.getRandomValues(new Uint8Array(16))),
    verifier: b64urlEncode(crypto.getRandomValues(new Uint8Array(32))),
    clientId: id, redirect: redirectUri(), tokenEndpoint: d.token_endpoint, issuer: d.issuer, name,
  };
  sessionStorage.setItem(PENDING, JSON.stringify(p));
  const auth = new URL(d.authorization_endpoint);
  auth.search = new URLSearchParams({
    response_type: "code", client_id: id, redirect_uri: p.redirect, scope: "openid", state: p.state,
    code_challenge: await sha256b64url(p.verifier), code_challenge_method: "S256",
  }).toString();
  location.assign(auth.toString());
  return new Promise<never>(() => {});
}

/** If the page was opened by the login provider's redirect, registers this browser. Returns true if it did. */
export async function finishLogin(): Promise<boolean> {
  const params = new URLSearchParams(location.search);
  if (!params.has("code") && !params.has("error")) return false;
  const raw = sessionStorage.getItem(PENDING);
  sessionStorage.removeItem(PENDING);
  history.replaceState(null, "", redirectUri()); // the code must not stay in the address bar
  if (params.get("error")) throw new Error(`Login failed: ${params.get("error_description") ?? params.get("error")}`);
  if (!raw) throw new Error("Login failed: this tab didn't start it. Try again.");
  const p = JSON.parse(raw) as Pending;
  if (params.get("state") !== p.state) throw new Error("Login failed: state mismatch.");
  const r = await fetch(p.tokenEndpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code: params.get("code") ?? "", redirect_uri: p.redirect, client_id: p.clientId, code_verifier: p.verifier }),
  });
  if (!r.ok) {
    if (r.status === 400 || r.status === 401) {
      const s = await getSettings();
      if (s.clients?.[p.issuer]?.id === p.clientId) {
        const ids = { ...s.clients }; delete ids[p.issuer];
        await updateSettings({ clients: ids });
      }
    }
    throw new Error(`Token exchange failed (${r.status}).`);
  }
  const tok = (await r.json()) as { access_token?: string };
  if (!tok.access_token) throw new Error("Token exchange returned no access_token.");
  const s = await getSettings();
  const reg = await registerDevice(s.relay!, tok.access_token, p.name);
  await updateSettings({ token: reg.token, deviceId: reg.id, signedOutReason: undefined, lastCreated: undefined });
  return true;
}
