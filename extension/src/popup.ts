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

function button(label: string, fn: () => Promise<unknown> | void, cls = ""): HTMLButtonElement {
  const b = document.createElement("button");
  b.textContent = label;
  if (cls) b.className = cls;
  b.onclick = () => busy(b, async () => { await fn(); });
  return b;
}

async function render() {
  const list = $("history");
  const items = await getHistory();
  $("empty").classList.toggle("hidden", items.length > 0);
  list.replaceChildren(...items.map(renderItem));
}

function renderItem(it: HistoryItem): HTMLLIElement {
  const li = document.createElement("li");
  const p = it.payload;
  const d = describe(p);
  if (!p) li.className = "bad";
  const t = document.createElement("div");
  t.className = "t";
  const who = it.mine ? "you" : deviceNames.get(it.sender) ?? "another device";
  const meta = document.createElement("span");
  meta.className = "muted";
  meta.textContent = `${who} · ${ago(it.created)}`;
  t.append(document.createTextNode(d.title), meta);
  const b = document.createElement("div");
  b.className = "b" + (p?.type === "link" ? " link" : "");
  b.textContent = d.text + (p && p.type !== "note" && p.body ? `\n${p.body}` : "");
  const row = document.createElement("div");
  row.className = "row";
  if (p?.type === "note") row.append(button("Copy", async () => { await navigator.clipboard.writeText(p.body); status("Copied."); }));
  if (p?.type === "link") {
    row.append(button("Open", () => { void ext.tabs.create({ url: p.url }); }));
    row.append(button("Copy", async () => { await navigator.clipboard.writeText(p.url); status("Copied."); }));
  }
  if (p?.type === "file" && it.fileId) {
    row.append(button("Download", async () => {
      const r = (await ext.runtime.sendMessage({ to: "bg", type: "open", id: it.id } satisfies Msg)) as { ok: boolean; error?: string };
      if (!r?.ok) throw new Error(r?.error ?? "download failed");
      status("Downloading…");
    }));
  }
  row.append(button("Delete", async () => {
    const s = await getSettings();
    await Api.from(s).deletePush(it.id).catch((e) => { if ((e as { status?: number }).status !== 404) throw e; });
    await mutateHistory((h) => h.filter((x) => x.id !== it.id));
  }, "danger"));
  li.append(t, b, row);
  return li;
}

void init();
