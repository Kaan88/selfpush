// selfpush web client: the extension's send / receive / pairing, in a normal web page.
// It runs while the tab is open (no background), so it catches up on everything when it opens.
import { Api, HttpError, fetchConfig, normalizeRelay } from "../../extension/src/api.ts";
import {
  b64decode, b64encode, decryptPushAny, derivePairKey, generatePairKeys, keyFromB64, keyId, openPairBox,
  pairCheckCode, pairCommit, parsePairingUri,
} from "../../extension/src/crypto.ts";
import { downloadFile, safePath } from "../../extension/src/files.ts";
import {
  describe, discardUpload, formatSize, getPendingUploads, retryUndecrypted, sendFiles, sendPayload, toItem, type Outgoing,
} from "../../extension/src/push.ts";
import { itemKey, keyTask, keyring, keysIdle, publishDeviceKey, receiveKeys, rollKey } from "../../extension/src/rotation.ts";
import { thumbUrl } from "../../extension/src/thumbs.ts";
import {
  clearCredentials, getHistory, isWebUrl, getSettings, mutateHistory, updateSettings, type HistoryItem, type Push,
} from "../../extension/src/store.ts";
import { finishLogin, redirectUri, startLogin } from "./login.ts";
import { defaultDeviceName, ext } from "./platform.ts";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const show = (id: string, on: boolean) => $(id).classList.toggle("hidden", !on);
const say = (id: string, text: string, error = false) => { const el = $(id); el.textContent = text; el.classList.toggle("error", error); };
const errorText = (e: unknown) => (e as Error)?.message ?? String(e);

async function guarded(btn: HTMLButtonElement, infoId: string, fn: () => Promise<unknown>) {
  btn.disabled = true;
  try { await fn(); } catch (e) { say(infoId, errorText(e), true); } finally { btn.disabled = false; }
}

let deviceNames = new Map<string, string>();

// ---------- setup ----------

async function render() {
  const s = await getSettings();
  const ready = !!(s.relay && s.token && s.key);
  show("setup", !ready);
  show("compose", ready);
  show("historyBox", ready);
  show("who", ready);
  show("banner", !!s.signedOutReason && !s.token);
  if (s.signedOutReason && !s.token) $("banner").textContent = s.signedOutReason;
  if (ready) { await renderHistory(); void loadDevices(); connect(); return; }
  disconnect();

  const relayDone = !!(s.relay && s.issuer);
  const loginDone = relayDone && !!s.token;
  $("stepRelay").classList.toggle("done", relayDone);
  $("stepLogin").classList.toggle("done", loginDone);
  $("stepLogin").classList.toggle("locked", !relayDone);
  $("stepKey").classList.toggle("locked", !loginDone);
  const relay = $<HTMLInputElement>("relay");
  if (!relay.value) relay.value = s.relay ?? "";
  if (relayDone) say("relayInfo", `Connected to ${new URL(s.relay!).host}.`);
  const name = $<HTMLInputElement>("deviceName");
  if (!name.value) name.value = defaultDeviceName();
  $<HTMLInputElement>("clientId").value = s.manualClientId ?? "";
  $("redirectUri").textContent = redirectUri();
  $<HTMLButtonElement>("loginBtn").textContent = loginDone ? "Signed in" : "Sign in";
  $<HTMLButtonElement>("loginBtn").disabled = loginDone;
}

async function connectRelay(input: string) {
  const relay = normalizeRelay(input);
  const cfg = await fetchConfig(relay);
  const s = await getSettings();
  if (s.relay && s.relay !== relay) {
    // The key belongs to the old relay. Keeping it would sign in to the new relay with a key
    // its devices don't have, and the setup page (where the user would pair) is hidden once ready.
    await clearCredentials();
    await updateSettings({
      key: undefined, oldKeys: undefined,
      deviceKey: undefined, deviceKeyPub: undefined, deviceKeyPublished: undefined,
    });
  }
  await updateSettings({ relay, issuer: cfg.issuer, signedOutReason: undefined });
}

$("relayForm").onsubmit = (ev) => {
  ev.preventDefault();
  const btn = (ev.currentTarget as HTMLFormElement).querySelector("button")!;
  void guarded(btn, "relayInfo", async () => {
    say("relayInfo", "Connecting…");
    await connectRelay($<HTMLInputElement>("relay").value);
    await render();
  });
};

$<HTMLButtonElement>("loginBtn").onclick = (ev) => guarded(ev.currentTarget as HTMLButtonElement, "loginInfo", async () => {
  await updateSettings({ manualClientId: $<HTMLInputElement>("clientId").value.trim() || undefined });
  say("loginInfo", "Opening your login provider…");
  await startLogin($<HTMLInputElement>("deviceName").value.trim() || defaultDeviceName());
});

async function setKey(raw: Uint8Array) {
  await updateSettings({ key: b64encode(raw), oldKeys: undefined, wrongKeyNotified: false, lastCreated: undefined });
  await ext.storage.local.set({ history: [] });
  await render();
  // The WebSocket may already be open (it connects as soon as there is a token), so its onopen
  // catch-up ran before the key existed. Fetch what arrived since then.
  void catchUp();
}

$("codeForm").onsubmit = (ev) => {
  ev.preventDefault();
  const btn = (ev.currentTarget as HTMLFormElement).querySelector("button")!;
  void guarded(btn, "keyInfo", async () => {
    const p = parsePairingUri($<HTMLInputElement>("pairCode").value.trim());
    const s = await getSettings();
    if (s.relay && normalizeRelay(p.server) !== s.relay && !confirm(`This code is for ${p.server}, but this browser uses ${s.relay}. Use the key anyway?`)) return;
    $<HTMLInputElement>("pairCode").value = "";
    await setKey(p.key);
  });
};

// Approve-to-pair as the new device (docs/pairing.md).
interface NewPair { api: Api; id: string; expires: number; pub: string; privateKey: CryptoKey; commit: string; approverPub?: string; key?: CryptoKey }
let pairing: NewPair | undefined;
let pairTimer: ReturnType<typeof setInterval> | undefined;
let pairBusy = false;

function endPair(message: string, error = false) {
  pairing = undefined;
  clearInterval(pairTimer);
  $<HTMLButtonElement>("pairBtn").disabled = false;
  show("cancelPairBtn", false);
  say("pairInfo", message, error);
}

async function pollPair() {
  const p = pairing;
  if (!p || pairBusy) return;
  pairBusy = true;
  try {
    if (Date.now() >= p.expires) { endPair("The request expired. Ask again when the other device is at hand.", true); return; }
    const r = await p.api.getPair(p.id);
    if (pairing !== p) return;
    if (r.id !== p.id || r.commit !== p.commit) throw new Error("Pairing request changed.");
    if (r.state === "waiting") return;
    if (!r.approverPub || (p.approverPub && p.approverPub !== r.approverPub)) throw new Error("Approver key changed.");
    p.approverPub = r.approverPub;
    p.key ??= await derivePairKey(p.privateKey, p.approverPub);
    if (r.state === "accepted") await p.api.changePair(p.id, "reveal", p.pub);
    else if (r.newPub !== p.pub) throw new Error("New device key changed.");
    const code = await pairCheckCode(p.pub, p.approverPub);
    const el = $("pairInfo");
    el.classList.remove("error");
    el.replaceChildren("Check that the other device shows this code, then approve there:", Object.assign(document.createElement("strong"), { textContent: code }));
    if (r.state !== "done") return;
    if (!r.box) throw new Error("The key was missing.");
    const raw = await openPairBox(p.key, p.id, r.box);
    endPair("");
    await p.api.deletePair(p.id).catch(() => {});
    await setKey(raw);
  } catch (e) {
    if (pairing !== p) return;
    if (e instanceof HttpError && e.status === 404) endPair("The request was rejected, cancelled or expired.", true);
    else if (e instanceof HttpError && e.status === 401) endPair(e.message, true);
    else if (!(e instanceof HttpError && e.status === 409)) say("pairInfo", errorText(e), true);
  } finally {
    pairBusy = false;
  }
}

$<HTMLButtonElement>("pairBtn").onclick = async () => {
  if (pairing) return;
  $<HTMLButtonElement>("pairBtn").disabled = true;
  say("pairInfo", "Sending the request…");
  try {
    const s = await getSettings();
    const api = Api.from(s);
    const name = (await api.devices()).find((d) => d.id === s.deviceId)?.name || defaultDeviceName();
    const keys = await generatePairKeys();
    const commit = await pairCommit(keys.pub);
    const { id, expires } = await api.createPair(commit, name);
    pairing = { api, id, expires, commit, ...keys };
    show("cancelPairBtn", true);
    say("pairInfo", "Waiting for approval. Open selfpush on your phone or another browser; it asks whether to add this one.");
    pairTimer = setInterval(() => void pollPair(), 2000);
    connect(); // the relay wakes us on every step
  } catch (e) {
    endPair(errorText(e), true);
  }
};
$<HTMLButtonElement>("cancelPairBtn").onclick = async () => {
  const p = pairing;
  if (!p) return;
  endPair("");
  await p.api.deletePair(p.id).catch(() => {});
};

// ---------- connection and receiving ----------

let ws: WebSocket | null = null;
let pingTimer: ReturnType<typeof setInterval> | undefined;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
let backoff = 1000;
let catchingUp: Promise<void> | null = null;

function connect() {
  void (async () => {
    const s = await getSettings();
    if (!s.relay || !s.token) return;
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
    clearTimeout(retryTimer);
    const api = Api.from(s);
    const sock = new WebSocket(api.wsUrl(), api.wsProtocols());
    ws = sock;
    sock.onopen = () => {
      backoff = 1000;
      clearInterval(pingTimer);
      pingTimer = setInterval(() => { if (sock.readyState === WebSocket.OPEN) sock.send("ping"); }, 20_000);
      void catchUp();
    };
    sock.onmessage = (ev) => {
      if (typeof ev.data !== "string" || ev.data === "pong") return;
      let msg: { t?: string; push?: Push; id?: string };
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.t === "push" && msg.push) void receive([msg.push], true);
      else if (msg.t === "delete" && msg.id) void mutateHistory((h) => h.filter((x) => x.id !== msg.id));
      else if (msg.t === "key") void syncKeys();
      else if (msg.t === "pair" && pairing && msg.id === pairing.id) void pollPair();
    };
    sock.onclose = (ev) => {
      if (ws === sock) ws = null;
      clearInterval(pingTimer);
      if (ev.code === 4001) { void clearCredentials("This browser was removed from another device.").then(render); return; }
      clearTimeout(retryTimer);
      const delay = backoff;
      backoff = Math.min(backoff * 2, 30_000);
      retryTimer = setTimeout(() => { void catchUp().finally(connect); }, delay);
    };
  })().catch((e) => console.warn("selfpush: websocket", e));
}

function disconnect() {
  clearTimeout(retryTimer);
  clearInterval(pingTimer);
  if (ws) { const w = ws; ws = null; w.onclose = null; try { w.close(); } catch { /* closed */ } }
}

/** Takes new keys (queued with key rolls, so both never write keys at once), then opens pushes that came first. */
function syncKeys(): Promise<void> {
  return keyTask(async () => {
    try {
      await publishDeviceKey();
      const { adopted, learned } = await receiveKeys();
      if (adopted) notify("key-rolled", "selfpush: new key", "Another device rolled a new encryption key. This browser now uses it.");
      if (learned) notifyItems((await retryUndecrypted()).notify);
    } catch (e) {
      if ((e as { status?: number }).status !== 401) console.warn("selfpush: keys", e);
    }
  });
}

function catchUp(): Promise<void> {
  if (catchingUp) return catchingUp;
  catchingUp = (async () => {
    const s = await getSettings();
    if (!s.relay || !s.token || !s.key) return;
    await syncKeys();
    try {
      let since = s.lastCreated ?? 0;
      for (;;) {
        const pushes = await Api.from(s).pushesSince(since);
        if (!pushes.length) break;
        await receive(pushes, false);
        since = pushes[pushes.length - 1].created;
        if (pushes.length < 500) break;
      }
    } catch (e) {
      if ((e as { status?: number }).status === 401) { disconnect(); await render(); }
      else console.warn("selfpush: catch-up", e);
    }
  })().finally(() => { catchingUp = null; });
  return catchingUp;
}

async function receive(pushes: Push[], live: boolean) {
  await keysIdle(); // a key arriving right now may be the one these pushes need
  const s = await getSettings();
  if (!s.key) return;
  const known = new Set((await getHistory()).map((h) => h.id));
  const keys = keyring(s);
  const items: HistoryItem[] = [];
  for (const p of pushes) {
    if (known.has(p.id)) continue;
    try {
      const { payload, key } = await decryptPushAny(keys, p);
      items.push(toItem(p, s.deviceId, payload, undefined, await keyId(b64decode(key))));
    } catch {
      // Kept, and tried again when a new key arrives (syncKeys).
      const item = toItem(p, s.deviceId, undefined, "decrypt");
      if (live && !item.mine) item.notify = true;
      items.push(item);
    }
  }
  await updateSettings({ lastCreated: Math.max(s.lastCreated ?? 0, ...pushes.map((p) => p.created)) });
  if (!items.length) return;
  await mutateHistory((h) => [...items.filter((i) => !h.some((x) => x.id === i.id)), ...h]);
  if (live) notifyItems(items);
}

/** Notifies received items while the tab is in the background; a group of files is one notification. */
function notifyItems(items: HistoryItem[]) {
  if (!document.hidden) return;
  const groups = new Set<string>();
  for (const it of items) {
    if (it.mine || !it.payload) continue;
    const g = it.payload.type === "file" ? it.payload.file.group : undefined;
    if (g && g.count > 1) { if (!groups.has(g.id)) notify(`group-${g.id}`, `${g.count} files`, "Open selfpush to save them."); groups.add(g.id); continue; }
    const d = describe(it.payload);
    notify(it.id, d.title, d.text.slice(0, 200), it.payload.type === "file" ? thumbUrl(it.payload.file.thumb) : undefined);
  }
}

/** A system notification while the tab is in the background (only after the user allowed them). */
function notify(tag: string, title: string, body: string, image?: string) {
  if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
  const n = new Notification(title, { body, tag, icon: image ?? "icon.svg" });
  n.onclick = () => { window.focus(); n.close(); };
}

// ---------- sending ----------

const target = () => $<HTMLSelectElement>("target").value || null;
const status = (text: string, error = false) => say("status", text, error);

async function loadDevices() {
  const s = await getSettings();
  try {
    const devs = await Api.from(s).devices();
    deviceNames = new Map(devs.map((d) => [d.id, d.name]));
    const sel = $<HTMLSelectElement>("target");
    const keep = sel.value || localStorage.getItem("selfpush:lastTarget") || "";
    sel.replaceChildren(new Option("All devices", ""), ...devs.filter((d) => d.id !== s.deviceId).map((d) => new Option(d.name, d.id)));
    if (devs.some((d) => d.id === keep)) sel.value = keep;
    await renderHistory();
  } catch (e) {
    if ((e as { status?: number }).status === 401) await render();
  }
}
$<HTMLSelectElement>("target").onchange = () => localStorage.setItem("selfpush:lastTarget", target() ?? "");

$<HTMLButtonElement>("sendNote").onclick = (ev) => guarded(ev.currentTarget as HTMLButtonElement, "status", async () => {
  const text = $<HTMLTextAreaElement>("note").value.trim();
  if (!text) return;
  const url = /^(https?:\/\/|ftp:\/\/)\S+$/i.test(text) ? text : null;
  await sendPayload(url ? { v: 1, type: "link", url } : { v: 1, type: "note", body: text }, target());
  $<HTMLTextAreaElement>("note").value = "";
  status("Sent.");
});
$<HTMLTextAreaElement>("note").onkeydown = (ev) => {
  if (ev.key === "Enter" && (ev.ctrlKey || ev.metaKey)) { ev.preventDefault(); $("sendNote").click(); }
};

$("pickFiles").onclick = () => $("files").click();
$("pickFolder").onclick = () => $("folder").click();
for (const id of ["files", "folder"]) {
  $<HTMLInputElement>(id).onchange = () => {
    const input = $<HTMLInputElement>(id);
    const files = [...(input.files ?? [])].map((file): Outgoing => ({ file, path: file.webkitRelativePath || undefined }));
    input.value = "";
    void upload(files);
  };
}

// Drag and drop anywhere on the page.
let dragDepth = 0;
addEventListener("dragenter", (e) => { if (!e.dataTransfer?.types.includes("Files") || $("compose").classList.contains("hidden")) return; dragDepth++; show("drop", true); });
addEventListener("dragleave", () => { if (--dragDepth <= 0) { dragDepth = 0; show("drop", false); } });
addEventListener("dragover", (e) => { if (e.dataTransfer?.types.includes("Files")) e.preventDefault(); });
addEventListener("drop", (e) => {
  if (!e.dataTransfer?.files.length) return;
  e.preventDefault();
  dragDepth = 0;
  show("drop", false);
  if ($("compose").classList.contains("hidden")) return;
  void upload([...e.dataTransfer.files].map((file) => ({ file })));
});

let uploading = false;
async function upload(files: Outgoing[]) {
  if (!files.length || uploading) return;
  uploading = true;
  const bar = $<HTMLProgressElement>("progress");
  const total = files.reduce((n, f) => n + f.file.size, 0);
  const sizes = files.map((f) => f.file.size);
  const buttons = [$<HTMLButtonElement>("pickFiles"), $<HTMLButtonElement>("pickFolder")];
  for (const b of buttons) b.disabled = true;
  show("progressBox", true);
  try {
    await sendFiles(files, target(), (p) => {
      const before = sizes.slice(0, p.index).reduce((n, x) => n + x, 0);
      bar.value = total ? (before + p.sent) / total : 1;
      status(`${p.resumed ? "Resuming" : "Sending"} ${p.count > 1 ? `file ${p.index + 1} of ${p.count}: ` : ""}${p.name}… Keep this tab open.`);
      $("progressText").textContent = `${formatSize(before + p.sent)} of ${formatSize(total)}`;
    });
    status(files.length > 1 ? `Sent ${files.length} files.` : `Sent ${files[0].file.name}.`);
  } catch (e) {
    status(`The upload stopped: ${errorText(e)}. Send the same files again to carry on where it stopped.`, true);
  } finally {
    uploading = false;
    show("progressBox", false);
    for (const b of buttons) b.disabled = false;
    void showPending();
  }
}

async function showPending() {
  const box = $("pending");
  const list = await getPendingUploads();
  box.replaceChildren();
  show("pending", list.length > 0);
  if (!list.length) return;
  const head = document.createElement("span");
  head.className = "muted";
  head.textContent = list.length > 1 ? `${list.length} uploads didn't finish. Send the same files again to resume.` : "An upload didn't finish. Send the same file again to resume.";
  box.append(head);
  for (const u of list) {
    const row = document.createElement("div");
    row.className = "row";
    const name = document.createElement("span");
    name.textContent = `${u.path ?? u.name} · ${formatSize(u.size)}`;
    const drop = document.createElement("button");
    drop.textContent = "Discard";
    drop.onclick = () => guarded(drop, "status", async () => { await discardUpload(u); await showPending(); });
    row.append(name, drop);
    box.append(row);
  }
}

// ---------- history ----------

const ICON: Record<string, string> = { note: "📝", link: "🔗", file: "📄" };

function ago(ms: number): string {
  const d = (Date.now() - ms) / 1000;
  if (d < 60) return "just now";
  if (d < 3600) return `${Math.floor(d / 60)} min ago`;
  if (d < 86400) return `${Math.floor(d / 3600)} h ago`;
  return new Date(ms).toLocaleDateString();
}

async function renderHistory() {
  const items = await getHistory();
  show("empty", items.length === 0);
  $("history").replaceChildren(...items.map(renderItem));
}

function renderItem(it: HistoryItem): HTMLLIElement {
  const li = document.createElement("li");
  li.tabIndex = 0;
  const p = it.payload;
  const icon = document.createElement("span");
  icon.className = "ic";
  const preview = p?.type === "file" ? thumbUrl(p.file.thumb) : undefined;
  if (preview) icon.append(Object.assign(document.createElement("img"), { src: preview, alt: "" }));
  else icon.textContent = p ? ICON[p.type] : "⚠";
  const txt = document.createElement("span");
  txt.className = "txt";
  const line = document.createElement("div");
  line.className = "line";
  const meta = document.createElement("div");
  meta.className = "meta";
  const who = it.mine ? "You" : deviceNames.get(it.sender) ?? "Another device";
  let hint = "";
  if (!p) line.textContent = "Can't decrypt this push (wrong key?)";
  else if (p.type === "note") { line.textContent = p.body.replace(/\s+/g, " "); hint = "Click to copy"; }
  else if (p.type === "link") { line.textContent = p.title || p.url; hint = "Click to open"; }
  else { line.textContent = `${p.file.path ?? p.file.name} · ${formatSize(p.file.size)}`; hint = "Click to save"; }
  meta.textContent = `${who} · ${ago(it.created)}${hint ? ` · ${hint}` : ""}`;
  txt.append(line, meta);
  const del = document.createElement("button");
  del.className = "del";
  del.textContent = "✕";
  del.title = "Delete everywhere";
  del.setAttribute("aria-label", "Delete everywhere");
  del.onclick = (ev) => {
    ev.stopPropagation();
    void guarded(del, "status", async () => {
      const s = await getSettings();
      await Api.from(s).deletePush(it.id).catch((e) => { if ((e as { status?: number }).status !== 404) throw e; });
      await mutateHistory((h) => h.filter((x) => x.id !== it.id));
    });
  };
  li.append(icon, txt, del);
  const act = () => void open(it, meta).catch((e) => status(errorText(e), true));
  li.onclick = act;
  li.onkeydown = (ev) => { if (ev.key === "Enter") act(); };
  return li;
}

async function open(it: HistoryItem, meta: HTMLElement) {
  const p = it.payload;
  if (!p) return;
  if (p.type === "note") { await navigator.clipboard.writeText(p.body); flash(meta, "Copied"); }
  else if (p.type === "link" && isWebUrl(p.url)) window.open(p.url, "_blank", "noopener,noreferrer");
  else if (p.type === "link") { await navigator.clipboard.writeText(p.url); flash(meta, "Copied"); }
  else if (it.fileId) { flash(meta, "Decrypting…", 60_000); await save(it); flash(meta, "Saved"); }
}

const flashes = new WeakMap<HTMLElement, { text: string; timer: ReturnType<typeof setTimeout> }>();
function flash(el: HTMLElement, text: string, ms = 1500) {
  const prev = flashes.get(el);
  if (prev) clearTimeout(prev.timer);
  const original = prev?.text ?? el.textContent ?? "";
  el.textContent = text;
  flashes.set(el, { text: original, timer: setTimeout(() => { el.textContent = original; flashes.delete(el); }, ms) });
}

async function save(it: HistoryItem) {
  const meta = it.payload?.type === "file" ? it.payload.file : undefined;
  if (!it.fileId || !meta) return;
  const s = await getSettings();
  const api = Api.from(s);
  const key = await itemKey(s, it, (id) => api.push(id));
  const blob = await downloadFile(api, await keyFromB64(key), it.fileId, meta);
  const url = URL.createObjectURL(blob);
  const a = Object.assign(document.createElement("a"), { href: url, download: safePath(meta).replaceAll("/", "_") });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

// ---------- menu ----------

const menu = $("menu");
$("menuBtn").onclick = (ev) => {
  ev.stopPropagation();
  const open = menu.classList.contains("hidden");
  show("menu", open);
  $("menuBtn").setAttribute("aria-expanded", String(open));
  $("notifyBtn").textContent = typeof Notification === "undefined" ? "Notifications aren't available here"
    : Notification.permission === "granted" ? "Notifications are on" : "Show notifications";
};
addEventListener("click", () => show("menu", false));
$("notifyBtn").onclick = () => { if (typeof Notification !== "undefined") void Notification.requestPermission(); };
$("rollBtn").onclick = async () => {
  if (!confirm("Roll a new encryption key? Your other devices get it automatically; devices with an older app must be paired again.")) return;
  try {
    const { sent, missing } = await keyTask(() => rollKey());
    const names = (l: { name: string }[]) => l.map((d) => `"${d.name}"`).join(", ");
    let text = `New key sent to ${sent.length ? names(sent) : "no other device"}.`;
    if (missing.length) text += ` Pair ${names(missing)} again with a pairing code.`;
    status(text, missing.length > 0);
  } catch (e) { status(errorText(e), true); }
};
$("signOutBtn").onclick = async () => {
  if (!confirm("Sign out and remove this browser from your devices?")) return;
  const s = await getSettings();
  try { await Api.from(s).revokeDevice("me"); } catch { /* already gone or offline */ }
  await clearCredentials();
  await updateSettings({ key: undefined, oldKeys: undefined, deviceKey: undefined, deviceKeyPub: undefined, deviceKeyPublished: undefined });
  await render();
};

// ---------- start ----------

ext.storage.onChanged.addListener((c) => {
  if (c.history) void renderHistory();
  if (c.settings) {
    const o = c.settings.oldValue as { token?: string; key?: string } | undefined;
    const n = c.settings.newValue as { token?: string; key?: string } | undefined;
    if (o?.token !== n?.token || o?.key !== n?.key) void render();
  }
});
document.addEventListener("visibilitychange", () => { if (!document.hidden) { void catchUp(); connect(); } });
setInterval(() => void renderHistory(), 60_000); // keeps "min ago" fresh

void (async () => {
  try {
    if (await finishLogin()) say("loginInfo", "");
  } catch (e) {
    await render();
    say("loginInfo", errorText(e), true);
    return;
  }
  // Served by the relay itself: use it without asking.
  const s = await getSettings();
  if (!s.relay) await connectRelay(location.origin).catch(() => {});
  await render();
  void showPending();
})();
