// Background (Chrome: service worker, Firefox: event page).
import { Api } from "./api.ts";
import { b64decode, decryptPushAny, keyFromB64, keyId } from "./crypto.ts";
import { downloadFile, safePath } from "./files.ts";
import { ext, IS_FIREFOX } from "./platform.ts";
import { describe, retryUndecrypted, sendPayload, toItem, type Msg } from "./push.ts";
import { itemKey, keyTask, keyring, keysIdle, publishDeviceKey, receiveKeys, rollKey } from "./rotation.ts";
import { thumbUrl } from "./thumbs.ts";
import { getHistory, isWebUrl, getSettings, mutateHistory, clearCredentials, updateSettings, type HistoryItem, type Push, type Settings } from "./store.ts";

const PING_MS = 20_000;
const WATCHDOG = "selfpush-watchdog";
const ICON = "icons/icon-128.png";

let ws: WebSocket | null = null;
let pingTimer: ReturnType<typeof setInterval> | undefined;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
let backoff = 1000;
let catchingUp: Promise<void> | null = null;

// ---------- connection ----------

async function connect(): Promise<void> {
  const s = await getSettings();
  if (!s.relay || !s.token) { disconnect(); return; }
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  clearTimeout(retryTimer);
  const api = Api.from(s);
  let sock: WebSocket;
  try {
    sock = new WebSocket(api.wsUrl(), api.wsProtocols());
  } catch (e) {
    console.warn("selfpush: websocket", e);
    scheduleReconnect();
    return;
  }
  ws = sock;
  sock.onopen = () => {
    backoff = 1000;
    clearInterval(pingTimer);
    pingTimer = setInterval(() => { if (sock.readyState === WebSocket.OPEN) sock.send("ping"); }, PING_MS);
    void catchUp();
  };
  sock.onmessage = (ev) => {
    if (typeof ev.data !== "string" || ev.data === "pong") return;
    let msg: { t?: string; push?: Push; id?: string };
    try { msg = JSON.parse(ev.data); } catch { return; }
    if (msg.t === "push" && msg.push) void receive([msg.push], true);
    else if (msg.t === "delete" && msg.id) void removeLocal(msg.id);
    else if (msg.t === "key") void syncKeys();
    else if (msg.t === "pair" && msg.id) {
      void ext.runtime.sendMessage({ type: "pair", id: msg.id }).catch(() => {});
    }
  };
  sock.onclose = (ev) => {
    if (ws === sock) ws = null;
    clearInterval(pingTimer);
    if (ev.code === 4001) { void signedOut("This browser was revoked from another device."); return; }
    scheduleReconnect();
  };
}

function scheduleReconnect() {
  clearTimeout(retryTimer);
  const delay = backoff;
  backoff = Math.min(backoff * 2, 30_000);
  // A failed handshake (e.g. 401) is invisible to WebSocket; catchUp() surfaces it via HTTP.
  retryTimer = setTimeout(() => { void catchUp().finally(() => connect()); }, delay);
}

function disconnect() {
  clearTimeout(retryTimer);
  clearInterval(pingTimer);
  if (ws) { const w = ws; ws = null; w.onclose = null; try { w.close(); } catch { /* ignore */ } }
}

async function signedOut(reason: string) {
  disconnect();
  await clearCredentials(reason);
  await setBadge();
}

async function setBadge() {
  const s = await getSettings();
  const bad = !s.token || !s.key;
  await ext.action.setBadgeText({ text: bad ? "!" : "" });
  if (bad) await ext.action.setBadgeBackgroundColor({ color: "#d93025" });
}

function catchUp(notify = true): Promise<void> {
  if (catchingUp) return catchingUp;
  catchingUp = (async () => {
    const s = await getSettings();
    if (!s.relay || !s.token || !s.key) return;
    await syncKeys();
    try {
      // Pages of up to 500, oldest first.
      let since = s.lastCreated ?? 0;
      for (;;) {
        const pushes = await Api.from(s).pushesSince(since);
        if (!pushes.length) break;
        await receive(pushes, notify);
        since = pushes[pushes.length - 1].created;
        if (pushes.length < 500) break;
      }
    } catch (e) {
      if ((e as { status?: number }).status === 401) { disconnect(); await setBadge(); }
      else console.warn("selfpush: catch-up", e);
    }
  })().finally(() => { catchingUp = null; });
  return catchingUp;
}

// ---------- receiving ----------

/**
 * Publishes this browser's device key and opens any new key waiting for it (docs/key-rotation.md), then opens
 * pushes that came before their key did. Queued with key rolls (keyTask), so both never write keys at once.
 */
function syncKeys(): Promise<void> {
  return keyTask(async () => {
    try {
      await publishDeviceKey();
      const { adopted, learned } = await receiveKeys();
      if (adopted) {
        await ext.notifications.create("key-rolled", {
          type: "basic", iconUrl: ICON, title: "selfpush: new key",
          message: "Another device rolled a new encryption key after removing a device. This browser now uses it.",
        });
      }
      if (learned) {
        const { opened, notify, left } = await retryUndecrypted();
        if (opened.length && !left) await ext.notifications.clear("wrong-key").catch(() => {});
        await notifyItems(notify);
      }
    } catch (e) {
      if ((e as { status?: number }).status !== 401) console.warn("selfpush: keys", e);
    }
  });
}

async function receive(pushes: Push[], notify: boolean) {
  await keysIdle(); // a key arriving right now may be the one these pushes need
  const s = await getSettings();
  if (!s.key) return;
  const known = new Set((await getHistory()).map((h) => h.id));
  const keys = keyring(s);
  const items: HistoryItem[] = [];
  let wrongKey = false;
  for (const p of pushes) {
    if (known.has(p.id)) continue;
    try {
      const { payload, key } = await decryptPushAny(keys, p);
      items.push(toItem(p, s.deviceId, payload, undefined, await keyId(b64decode(key))));
    } catch {
      // Kept, and tried again when a new key arrives (syncKeys).
      const item = toItem(p, s.deviceId, undefined, "decrypt");
      if (notify && !item.mine) item.notify = true;
      items.push(item);
      if (p.sender !== s.deviceId) wrongKey = true;
    }
  }
  const newest = Math.max(s.lastCreated ?? 0, ...pushes.map((p) => p.created));
  await updateSettings({ lastCreated: newest });
  if (!items.length) return;
  await mutateHistory((h) => [...items.filter((i) => !h.some((x) => x.id === i.id)), ...h]);

  if (wrongKey && !(await getSettings()).wrongKeyNotified) {
    await updateSettings({ wrongKeyNotified: true });
    await ext.notifications.create("wrong-key", {
      type: "basic", iconUrl: ICON, title: "selfpush: wrong key",
      message: "A push could not be decrypted. Re-pair this browser with the pairing code from another device.",
    });
  }
  if (notify) await notifyItems(items);
}

async function notifyItems(items: HistoryItem[]) {
  const groups = new Set<string>();
  for (const it of items) {
    if (it.mine || !it.payload) continue;
    const group = it.payload.type === "file" ? it.payload.file.group : undefined;
    if (group && group.count > 1) { groups.add(group.id); continue; }
    const d = describe(it.payload);
    const hint = it.payload.type === "note" ? "Click to copy" : it.payload.type === "link" ? "Click to open" : "Click to save";
    const message = `${d.text.slice(0, 300)}\n${hint}`;
    // Chrome shows a picture in the notification; Firefox only knows "basic".
    const image = !IS_FIREFOX && it.payload.type === "file" ? thumbUrl(it.payload.file.thumb) : undefined;
    await ext.notifications.create(it.id, image
      ? { type: "image", iconUrl: ICON, title: d.title, message, imageUrl: image }
      : { type: "basic", iconUrl: ICON, title: d.title, message });
  }
  for (const id of groups) await notifyGroup(id);
}

const groupItems = async (id: string) => (await getHistory()).filter((h) => h.payload?.type === "file" && h.payload.file.group?.id === id);

/** One notification per batch of files, updated as more of them arrive. */
async function notifyGroup(id: string) {
  const items = await groupItems(id);
  const first = items[0]?.payload;
  if (first?.type !== "file" || !first.file.group) return;
  const count = first.file.group.count;
  const folder = first.file.path?.split("/")[0];
  const names = items.map((h) => (h.payload?.type === "file" ? h.payload.file.name : "")).slice(0, 4).join(", ");
  const got = items.length < count ? `${items.length} of ${count} files so far` : `${count} files`;
  await ext.notifications.create(`group-${id}`, {
    type: "basic", iconUrl: ICON, title: folder && first.file.path?.includes("/") ? `Folder ${folder}: ${got}` : got,
    message: `${names}${items.length > 4 ? ", …" : ""}\nClick to save all`,
  });
}

async function removeLocal(id: string) {
  await mutateHistory((h) => h.filter((x) => x.id !== id));
  await ext.notifications.clear(id).catch(() => {});
}

// ---------- acting on items ----------

async function act(id: string) {
  const item = (await getHistory()).find((h) => h.id === id);
  const p = item?.payload;
  if (!p) return;
  if (p.type === "note") await copyText(p.body);
  else if (p.type === "link") await (isWebUrl(p.url) ? ext.tabs.create({ url: p.url }) : copyText(p.url));
  else if (p.type === "file" && item.fileId) await saveFile(item);
}

async function ensureOffscreen() {
  const off = (ext as typeof chrome).offscreen;
  const url = ext.runtime.getURL("offscreen.html");
  const existing = await ext.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT" as chrome.runtime.ContextType], documentUrls: [url] });
  if (existing.length) return;
  try {
    await off.createDocument({
      url: "offscreen.html",
      reasons: ["CLIPBOARD" as chrome.offscreen.Reason, "BLOBS" as chrome.offscreen.Reason],
      justification: "Copy received notes to the clipboard and hand decrypted files to the downloads API.",
    });
  } catch (e) {
    if (!String(e).includes("single offscreen")) throw e;
  }
}

async function toOffscreen<T>(msg: Msg): Promise<T> {
  await ensureOffscreen();
  const r = (await ext.runtime.sendMessage(msg)) as { ok: boolean; error?: string } & T;
  if (!r?.ok) throw new Error(r?.error ?? "offscreen failed");
  return r;
}

async function copyText(text: string) {
  if (IS_FIREFOX) await navigator.clipboard.writeText(text);
  else await toOffscreen({ to: "offscreen", type: "copy", text });
}

const blobUrls = new Map<number, string>();

async function saveFile(item: HistoryItem) {
  const s = await getSettings();
  const fileId = item.fileId, meta = item.payload?.type === "file" ? item.payload.file : undefined;
  if (!s.relay || !s.token || !s.key || !fileId || !meta) return;
  try {
    const api = Api.from(s);
    const key = await itemKey(s, item, (id) => api.push(id));
    let url: string;
    if (IS_FIREFOX) {
      const blob = await downloadFile(api, await keyFromB64(key), fileId, meta);
      url = URL.createObjectURL(blob);
    } else {
      ({ url } = await toOffscreen<{ url: string }>({ to: "offscreen", type: "decrypt", relay: s.relay, token: s.token, key, fileId, meta }));
    }
    const dlId = await ext.downloads.download({ url, filename: safePath(meta), saveAs: false, conflictAction: "uniquify" });
    blobUrls.set(dlId, url);
  } catch (e) {
    await ext.notifications.create(`err-${fileId}`, {
      type: "basic", iconUrl: ICON, title: "selfpush: download failed", message: String((e as Error).message ?? e),
    });
  }
}

ext.downloads.onChanged.addListener((d) => {
  const url = blobUrls.get(d.id);
  if (!url || !d.state || d.state.current === "in_progress") return;
  blobUrls.delete(d.id);
  if (IS_FIREFOX) URL.revokeObjectURL(url);
  else void ext.runtime.sendMessage({ to: "offscreen", type: "revoke", url } satisfies Msg).catch(() => {});
});

// ---------- context menus ----------

function createMenus() {
  ext.contextMenus.removeAll(() => {
    const items: [string, string, [`${chrome.contextMenus.ContextType}`]][] = [
      ["send-selection", "Send selection as note", ["selection"]],
      ["send-link", "Send link", ["link"]],
      ["send-image", "Send image link", ["image"]],
      ["send-page", "Send this page", ["page"]],
    ];
    for (const [id, title, contexts] of items) ext.contextMenus.create({ id, title, contexts });
  });
}

ext.contextMenus.onClicked.addListener((info, tab) => {
  const p =
    info.menuItemId === "send-selection" && info.selectionText ? { v: 1 as const, type: "note" as const, body: info.selectionText } :
    info.menuItemId === "send-link" && info.linkUrl ? { v: 1 as const, type: "link" as const, url: info.linkUrl } :
    info.menuItemId === "send-image" && info.srcUrl ? { v: 1 as const, type: "link" as const, url: info.srcUrl } :
    info.menuItemId === "send-page" && tab?.url ? { v: 1 as const, type: "link" as const, url: tab.url, title: tab.title } :
    null;
  if (!p) return;
  sendPayload(p, null).catch((e) =>
    ext.notifications.create({ type: "basic", iconUrl: ICON, title: "selfpush: send failed", message: String(e?.message ?? e) }));
});

// ---------- events ----------

ext.notifications.onClicked.addListener((id) => {
  void ext.notifications.clear(id);
  if (id.startsWith("group-")) {
    void groupItems(id.slice(6)).then(async (items) => { for (const it of items.reverse()) await act(it.id); });
    return;
  }
  if (id === "wrong-key") { void ext.runtime.openOptionsPage(); return; }
  if (id.startsWith("err-")) return;
  void act(id).catch((e) => console.warn("selfpush: act", e));
});

ext.runtime.onMessage.addListener((raw, _sender, respond) => {
  const msg = raw as Msg;
  if (msg?.to !== "bg") return;
  const run = async () => {
    switch (msg.type) {
      case "connect":
        disconnect();
        await setBadge();
        if (msg.initial) await catchUp(false); // fill history silently after sign-in
        await connect();
        return {};
      case "open": await act(msg.id); return {};
      case "send": return { push: await sendPayload(msg.payload, msg.target) };
      case "roll": return await keyTask(() => rollKey(msg.exclude));
    }
  };
  run().then((r) => respond({ ok: true, ...r }), (e) => respond({ ok: false, error: String(e?.message ?? e) }));
  return true;
});

ext.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !changes.settings) return;
  const o = (changes.settings.oldValue ?? {}) as Settings, n = (changes.settings.newValue ?? {}) as Settings;
  if (o.token !== n.token || o.key !== n.key || o.relay !== n.relay) {
    void setBadge();
    if (!n.token || o.token !== n.token || o.relay !== n.relay) {
      disconnect();
      if (n.token) void connect();
    }
  }
});

ext.alarms.onAlarm.addListener((a) => { if (a.name === WATCHDOG) void connect(); });

function start() {
  void ext.alarms.create(WATCHDOG, { periodInMinutes: 0.5 });
  void setBadge();
  void connect();
}

ext.runtime.onInstalled.addListener(() => { createMenus(); start(); });
ext.runtime.onStartup.addListener(start);
// Every wake-up of the service worker / event page also (re)connects.
void connect();
