import { ext } from "./platform.ts";
import type { Payload } from "../../spec/crypto.ts";

export interface Settings {
  relay?: string;           // e.g. https://selfpush.example.workers.dev (no trailing slash)
  issuer?: string;          // from /api/config
  token?: string;           // device token
  deviceId?: string;
  key?: string;             // base64 (standard) 32-byte AES key
  oldKeys?: string[];       // earlier keys, newest first, to read pushes sent before a key rotation
  deviceKey?: string;       // this browser's P-256 key for key rotation (PKCS#8, base64url)
  deviceKeyPub?: string;    // its public point (base64url)
  deviceKeyPublished?: string; // "<deviceId>:<keyId>" the relay has it MACed under
  clients?: Record<string, OidcClient>; // issuer -> dynamically registered client
  manualClientId?: string;  // user-entered fallback
  manualLoopback?: boolean; // the manual client uses the loopback redirect
  lastCreated?: number;     // newest push.created seen
  wrongKeyNotified?: boolean;
  signedOutReason?: string;
}

/** "identity": identity.launchWebAuthFlow with getRedirectURL();
 *  "loopback": RFC 8252 loopback redirect, login in a normal tab (providers that refuse https redirects). */
export type RedirectMode = "identity" | "loopback";
export interface OidcClient { id: string; mode: RedirectMode }

export interface Push {
  id: string;
  created: number;
  sender: string;
  target: string | null;
  envelope: string;
  file_id: string | null;
}

export interface HistoryItem {
  id: string;
  created: number;
  sender: string;
  target: string | null;
  fileId: string | null;
  mine: boolean;
  payload?: Payload;
  error?: string;
  keyId?: string; // which key opened it, when it wasn't the current one (files need the same key)
}

export const HISTORY_MAX = 50;

export async function getSettings(): Promise<Settings> {
  return ((await ext.storage.local.get("settings")).settings as Settings | undefined) ?? {};
}

export async function updateSettings(patch: Partial<Settings>): Promise<Settings> {
  const s = { ...(await getSettings()), ...patch };
  for (const k of Object.keys(s) as (keyof Settings)[]) if (s[k] === undefined) delete s[k];
  await ext.storage.local.set({ settings: s });
  return s;
}

export async function getHistory(): Promise<HistoryItem[]> {
  return ((await ext.storage.local.get("history")).history as HistoryItem[] | undefined) ?? [];
}

// Serialize history writes inside one context (several pushes can arrive at once).
let chain: Promise<unknown> = Promise.resolve();
export function mutateHistory(fn: (h: HistoryItem[]) => HistoryItem[]): Promise<HistoryItem[]> {
  const next = chain.then(async () => {
    const h = fn(await getHistory())
      .sort((a, b) => b.created - a.created)
      .slice(0, HISTORY_MAX);
    await ext.storage.local.set({ history: h });
    return h;
  });
  chain = next.catch(() => {});
  return next;
}

/** Credentials are cleared on sign-out and on 401; relay, key and client IDs are kept. */
export async function clearCredentials(reason?: string): Promise<void> {
  await updateSettings({ token: undefined, deviceId: undefined, lastCreated: undefined, signedOutReason: reason });
  await ext.storage.local.set({ history: [] });
}
