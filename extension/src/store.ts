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
  keyId?: string;   // the key that opened or sealed it (its file needs the same key); older items may lack it
  notify?: boolean; // couldn't be opened yet: notify if a key that arrives later opens it
}

/** History entries kept; a group of files counts as one entry. */
export const HISTORY_MAX = 50;
/** Hard cap on stored items, so that a few big groups (Android sends up to 500 files at once) stay bounded. */
export const HISTORY_ITEMS_MAX = 1000;

const groupOf = (h: HistoryItem) => (h.payload?.type === "file" ? h.payload.file.group?.id : undefined);

/**
 * Keeps the newest HISTORY_MAX entries, where all the files of a group are one entry, so that a received folder
 * can be saved as a whole. Items past the first HISTORY_MAX lose their preview image to stay well inside the
 * storage quota (chrome.storage.local: 10 MB, localStorage: 5 MB): about 0.5 KB each without it.
 */
/** Links from other devices are opened only when they are web pages; anything else (javascript:, file:, …) is copied instead. */
export function isWebUrl(url: string): boolean {
  try { return ["http:", "https:"].includes(new URL(url).protocol); } catch { return false; }
}

export function trimHistory(sorted: HistoryItem[]): HistoryItem[] {
  const out: HistoryItem[] = [];
  const groups = new Set<string>();
  let entries = 0;
  for (const h of sorted) {
    if (out.length >= HISTORY_ITEMS_MAX) break;
    const g = groupOf(h);
    if (!g || !groups.has(g)) {
      if (entries >= HISTORY_MAX) continue;
      entries++;
      if (g) groups.add(g);
    }
    if (out.length >= HISTORY_MAX && h.payload?.type === "file" && h.payload.file.thumb) {
      const { thumb: _, ...file } = h.payload.file;
      out.push({ ...h, payload: { ...h.payload, file } });
    } else out.push(h);
  }
  return out;
}

export async function getSettings(): Promise<Settings> {
  return ((await ext.storage.local.get("settings")).settings as Settings | undefined) ?? {};
}

// Settings are read, merged and written back; two writers at once (a key roll and a catch-up
// advancing lastCreated) would otherwise each overwrite the other's change.
let settingsChain: Promise<unknown> = Promise.resolve();
export function updateSettings(patch: Partial<Settings>): Promise<Settings> {
  const next = settingsChain.then(async () => {
    const s = { ...(await getSettings()), ...patch };
    for (const k of Object.keys(s) as (keyof Settings)[]) if (s[k] === undefined) delete s[k];
    await ext.storage.local.set({ settings: s });
    return s;
  });
  settingsChain = next.catch(() => {});
  return next;
}

export async function getHistory(): Promise<HistoryItem[]> {
  return ((await ext.storage.local.get("history")).history as HistoryItem[] | undefined) ?? [];
}

// Serialize history writes inside one context (several pushes can arrive at once).
let chain: Promise<unknown> = Promise.resolve();
export function mutateHistory(fn: (h: HistoryItem[]) => HistoryItem[]): Promise<HistoryItem[]> {
  const next = chain.then(async () => {
    const h = trimHistory(fn(await getHistory()).sort((a, b) => b.created - a.created));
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
