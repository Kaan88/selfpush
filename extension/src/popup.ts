import { Api } from "./api.ts";
import { ext, IS_FIREFOX } from "./platform.ts";
import { describe, formatSize, sendFile, sendPayload, type Msg } from "./push.ts";
import { getHistory, getSettings, mutateHistory, type HistoryItem } from "./store.ts";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const inTab = location.hash === "#tab";
if (inTab) document.body.classList.add("tab");

let deviceNames = new Map<string, string>();

function status(text: string, isError = false) {
  const el = $("status");
  el.textContent = text;
  el.className = isError ? "error" : "muted";
}
const target = () => $<HTMLSelectElement>("target").value || null;

async function busy(btn: HTMLButtonElement, fn: () => Promise<unknown>) {
  btn.disabled = true;
  try { await fn(); } catch (e) { status((e as Error).message ?? String(e), true); } finally { btn.disabled = false; }
}

async function init() {
  const s = await getSettings();
  if (!s.relay || !s.token || !s.key) {
    $("setup").classList.remove("hidden");
    if (s.signedOutReason) $("setupReason").textContent = ` (${s.signedOutReason})`;
    $("openOptions").onclick = () => { void ext.runtime.openOptionsPage(); window.close(); };
    return;
  }
  $("main").classList.remove("hidden");
  $("settings").onclick = () => { void ext.runtime.openOptionsPage(); if (!inTab) window.close(); };

  const saved = (await ext.storage.local.get("lastTarget")).lastTarget as string | undefined;
  Api.from(s).devices().then((devs) => {
    deviceNames = new Map(devs.map((d) => [d.id, d.name]));
    const sel = $<HTMLSelectElement>("target");
    for (const d of devs) {
      if (d.id === s.deviceId) continue;
      const o = document.createElement("option");
      o.value = d.id; o.textContent = d.name;
      sel.append(o);
    }
    if (saved && devs.some((d) => d.id === saved)) sel.value = saved;
    void render();
  }).catch((e) => status((e as Error).message, true));
  $<HTMLSelectElement>("target").onchange = () => ext.storage.local.set({ lastTarget: target() ?? "" });

  $<HTMLButtonElement>("sendNote").onclick = (ev) => busy(ev.currentTarget as HTMLButtonElement, async () => {
    const body = $<HTMLTextAreaElement>("note").value;
    if (!body.trim()) return;
    await sendPayload({ v: 1, type: "note", body }, target());
    $<HTMLTextAreaElement>("note").value = "";
    status("Sent.");
  });
  $<HTMLButtonElement>("sendTab").onclick = (ev) => busy(ev.currentTarget as HTMLButtonElement, async () => {
    const [tab] = await ext.tabs.query({ active: true, lastFocusedWindow: true });
    if (!tab?.url || !/^(https?|ftp|file):/.test(tab.url)) throw new Error("This tab has no shareable URL.");
    const body = $<HTMLTextAreaElement>("note").value.trim();
    await sendPayload({ v: 1, type: "link", url: tab.url, title: tab.title || undefined, ...(body ? { body } : {}) }, target());
    $<HTMLTextAreaElement>("note").value = "";
    status("Sent.");
  });
  $("pickFile").onclick = () => {
    // Firefox closes the popup when the file dialog opens, so pick files in a tab there.
    if (IS_FIREFOX && !inTab) { void ext.tabs.create({ url: ext.runtime.getURL("popup.html#tab") }); window.close(); return; }
    $<HTMLInputElement>("file").click();
  };
  $<HTMLInputElement>("file").onchange = async () => {
    const input = $<HTMLInputElement>("file");
    const file = input.files?.[0];
    input.value = "";
    if (!file) return;
    const box = $("progressBox"), bar = $<HTMLProgressElement>("progress");
    box.classList.remove("hidden");
    status(inTab ? `Uploading ${file.name}…` : `Uploading ${file.name}… keep this popup open.`);
    $<HTMLButtonElement>("pickFile").disabled = true;
    try {
      await sendFile(file, target(), (sent, total) => {
        bar.value = total ? sent / total : 1;
        $("progressText").textContent = ` ${formatSize(sent)} / ${formatSize(total)}`;
      });
      status(`Sent ${file.name}.`);
    } catch (e) {
      status(`Upload failed: ${(e as Error).message}`, true);
    } finally {
      box.classList.add("hidden");
      $<HTMLButtonElement>("pickFile").disabled = false;
    }
  };

  await render();
  ext.storage.onChanged.addListener((c, area) => { if (area === "local" && c.history) void render(); });
}

function ago(ms: number): string {
  const d = (Date.now() - ms) / 1000;
  if (d < 60) return "now";
  if (d < 3600) return `${Math.floor(d / 60)} min`;
  if (d < 86400) return `${Math.floor(d / 3600)} h`;
  return new Date(ms).toLocaleDateString();
}

const ICON: Record<string, string> = { note: "📝", link: "🔗", file: "📄" };

async function render() {
  const list = $("history");
  const items = await getHistory();
  $("empty").classList.toggle("hidden", items.length > 0);
  const open = new Set([...list.querySelectorAll("li.open")].map((li) => (li as HTMLElement).dataset.id));
  list.replaceChildren(...items.map((it) => renderItem(it, open.has(it.id))));
}

/** Briefly replaces the row's meta text with a confirmation. */
function flash(li: HTMLElement, text: string) {
  const meta = li.querySelector(".meta") as HTMLElement;
  const old = meta.textContent;
  li.classList.add("flash");
  meta.textContent = text;
  setTimeout(() => { li.classList.remove("flash"); meta.textContent = old; }, 1200);
}

function iconButton(label: string, title: string, fn: () => Promise<void>, cls = ""): HTMLButtonElement {
  const b = document.createElement("button");
  b.textContent = label;
  b.title = title;
  b.setAttribute("aria-label", title);
  b.className = "icon" + (cls ? " " + cls : "");
  b.onclick = (ev) => { ev.stopPropagation(); void busy(b, fn); };
  return b;
}

function renderItem(it: HistoryItem, isOpen: boolean): HTMLLIElement {
  const li = document.createElement("li");
  li.dataset.id = it.id;
  li.tabIndex = 0;
  const p = it.payload;
  const who = it.mine ? "you" : deviceNames.get(it.sender) ?? "another device";

  // One-line summary + optional full text.
  let line: string;
  let full = "";
  if (!p) { line = "Can't decrypt this push (wrong key? re-pair this browser)"; li.classList.add("bad"); }
  else if (p.type === "note") { line = (p.title ? p.title + ": " : "") + p.body.replace(/\s+/g, " "); full = p.body; }
  else if (p.type === "link") { line = p.title || p.url; full = (p.title ? p.url + "\n" : "") + (p.body ?? ""); }
  else { line = `${p.file.name} · ${formatSize(p.file.size)}`; full = p.body ?? ""; }
  full = full.trim();
  const expandable = !!full && (full !== line || full.length > 60);

  const icon = document.createElement("span");
  icon.className = "ic";
  icon.textContent = p ? ICON[p.type] : "⚠";
  const text = document.createElement("span");
  text.className = "txt";
  text.textContent = line;
  text.title = p?.type === "link" ? p.url : line;
  const meta = document.createElement("span");
  meta.className = "meta muted";
  meta.textContent = `${who} · ${ago(it.created)}`;
  const acts = document.createElement("span");
  acts.className = "acts";

  const copyText = p?.type === "note" ? p.body : p?.type === "link" ? p.url : null;
  if (copyText !== null) acts.append(iconButton("⧉", "Copy", async () => { await navigator.clipboard.writeText(copyText); flash(li, "Copied ✓"); }));
  acts.append(iconButton("🗑", "Delete", async () => {
    const s = await getSettings();
    await Api.from(s).deletePush(it.id).catch((e) => { if ((e as { status?: number }).status !== 404) throw e; });
    await mutateHistory((h) => h.filter((x) => x.id !== it.id));
  }, "danger"));

  const row = document.createElement("div");
  row.className = "line";
  if (expandable) {
    const tog = document.createElement("button");
    tog.className = "icon tog";
    tog.textContent = "▸";
    tog.title = "Show all";
    tog.setAttribute("aria-label", "Show all");
    tog.onclick = (ev) => { ev.stopPropagation(); li.classList.toggle("open"); };
    row.append(tog);
  }
  row.append(icon, text, meta, acts);
  li.append(row);
  if (expandable) {
    const body = document.createElement("div");
    body.className = "full";
    body.textContent = full;
    li.append(body);
  }
  if (isOpen) li.classList.add("open");

  // Clicking the row does the obvious thing.
  const primary = async () => {
    if (!p) return;
    if (p.type === "note") { await navigator.clipboard.writeText(p.body); flash(li, "Copied ✓"); }
    else if (p.type === "link") { await ext.tabs.create({ url: p.url }); }
    else if (it.fileId) {
      const r = (await ext.runtime.sendMessage({ to: "bg", type: "open", id: it.id } satisfies Msg)) as { ok: boolean; error?: string };
      if (!r?.ok) throw new Error(r?.error ?? "download failed");
      flash(li, "Downloading…");
    }
  };
  const run = () => primary().catch((e) => status((e as Error).message ?? String(e), true));
  li.onclick = (ev) => { if (!(ev.target as HTMLElement).closest(".full")) void run(); };
  li.onkeydown = (ev) => { if (ev.key === "Enter") void run(); };
  li.title = !p ? "" : p.type === "note" ? "Click to copy" : p.type === "link" ? "Click to open" : "Click to download";
  return li;
}

void init();
