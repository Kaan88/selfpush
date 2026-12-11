import { Api, HttpError } from "./api.ts";
import { b64decode, derivePairKey, generatePairKeys, pairCheckCode, pairCommit, sealPairBox } from "./crypto.ts";
import { ext, IS_FIREFOX } from "./platform.ts";
import { describe, discardUpload, formatSize, getPendingUploads, sendFiles, sendPayload, type Msg, type Outgoing } from "./push.ts";
import { thumbUrl } from "./thumbs.ts";
import { getHistory, isWebUrl, getSettings, mutateHistory, type HistoryItem, type Settings } from "./store.ts";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const locationParams = new URLSearchParams(location.hash.slice(1));
const inTab = locationParams.has("tab");
if (inTab) document.body.classList.add("tab");

let deviceNames = new Map<string, string>();

function status(text: string, isError = false) {
  const el = $("status");
  el.textContent = text;
  el.className = isError ? "error" : "muted";
}
const target = () => $<HTMLSelectElement>("target").value || null;
/** "Sent to Pixel 8." or "Sent to all devices." */
const sentTo = (what = "Sent") => {
  const sel = $<HTMLSelectElement>("target");
  return `${what} to ${sel.value ? sel.selectedOptions[0]?.textContent : "all devices"}.`;
};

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
  watchPairing(Api.from(s), s);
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
    // A lone link goes as a link, so the other side opens it.
    const url = /^(https?|ftp):\/\/\S+$/i.test(body.trim()) ? body.trim() : null;
    await sendPayload(url ? { v: 1, type: "link", url } : { v: 1, type: "note", body }, target());
    $<HTMLTextAreaElement>("note").value = "";
    status(sentTo());
  });
  $<HTMLTextAreaElement>("note").onkeydown = (ev) => {
    if (ev.key === "Enter" && (ev.ctrlKey || ev.metaKey)) { ev.preventDefault(); $("sendNote").click(); }
  };
  void ext.tabs.query({ active: true, lastFocusedWindow: true }).then(([tab]) => {
    if (tab?.title) $("sendTab").title = `Send "${tab.title}"`;
  }).catch(() => {});
  $<HTMLButtonElement>("sendTab").onclick = (ev) => busy(ev.currentTarget as HTMLButtonElement, async () => {
    const [tab] = await ext.tabs.query({ active: true, lastFocusedWindow: true });
    if (!tab?.url || !/^(https?|ftp|file):/.test(tab.url)) throw new Error("This tab has no shareable URL.");
    const body = $<HTMLTextAreaElement>("note").value.trim();
    await sendPayload({ v: 1, type: "link", url: tab.url, title: tab.title || undefined, ...(body ? { body } : {}) }, target());
    $<HTMLTextAreaElement>("note").value = "";
    status(sentTo("Sent this tab"));
  });
  const pick = (input: string) => () => {
    // Firefox closes the popup when the file dialog opens, so pick files in a tab there.
    if (IS_FIREFOX && !inTab) { void ext.tabs.create({ url: ext.runtime.getURL(`popup.html#tab&pick=${input}`) }); window.close(); return; }
    $<HTMLInputElement>(input).click();
  };
  $("pickFile").onclick = pick("file");
  $("pickFolder").onclick = pick("folder");
  for (const id of ["file", "folder"]) {
    $<HTMLInputElement>(id).onchange = () => {
      const input = $<HTMLInputElement>(id);
      const files = [...(input.files ?? [])].map((file): Outgoing => ({ file, path: file.webkitRelativePath || undefined }));
      input.value = "";
      void upload(files);
    };
  }
  const want = locationParams.get("pick");
  if (inTab && (want === "file" || want === "folder")) status(want === "folder" ? "Pick a folder to send." : "Pick the files to send.");
  void showPending();

  await render();
  ext.storage.onChanged.addListener((c, area) => { if (area === "local" && c.history) void render(); });
}

async function upload(files: Outgoing[]) {
  if (!files.length) return;
  const box = $("progressBox"), bar = $<HTMLProgressElement>("progress");
  const total = files.reduce((n, f) => n + f.file.size, 0);
  const sizes = files.map((f) => f.file.size);
  const buttons = [$<HTMLButtonElement>("pickFile"), $<HTMLButtonElement>("pickFolder")];
  box.classList.remove("hidden");
  for (const b of buttons) b.disabled = true;
  const keepOpen = inTab ? "" : " Keep this popup open.";
  try {
    await sendFiles(files, target(), (p) => {
      const before = sizes.slice(0, p.index).reduce((n, x) => n + x, 0);
      bar.value = total ? (before + p.sent) / total : 1;
      const which = p.count > 1 ? `File ${p.index + 1} of ${p.count}: ` : "";
      status(`${p.resumed ? "Resuming" : "Uploading"} ${which}${p.name}…${keepOpen}`);
      $("progressText").textContent = ` ${formatSize(before + p.sent)} / ${formatSize(total)}`;
    });
    status(files.length > 1 ? `Sent ${files.length} files.` : `Sent ${files[0].file.name}.`);
  } catch (e) {
    status(`Upload stopped: ${(e as Error).message}. Pick the same files again to carry on where it stopped.`, true);
  } finally {
    box.classList.add("hidden");
    for (const b of buttons) b.disabled = false;
    void showPending();
  }
}

/** Unfinished uploads: sending the same file again resumes, or they can be dropped here. */
async function showPending() {
  const box = $("pending");
  const list = await getPendingUploads();
  box.replaceChildren();
  box.classList.toggle("hidden", !list.length);
  if (!list.length) return;
  const head = document.createElement("p");
  head.className = "muted";
  head.textContent = list.length > 1 ? `${list.length} uploads did not finish. Send the same files again to resume.` : "An upload did not finish. Send the same file again to resume.";
  box.append(head);
  for (const u of list) {
    const row = document.createElement("div");
    row.className = "row pending-row";
    const name = document.createElement("span");
    name.textContent = `${u.path ?? u.name} · ${formatSize(u.size)}`;
    const drop = document.createElement("button");
    drop.textContent = "Discard";
    drop.onclick = () => busy(drop, async () => { await discardUpload(u); await showPending(); });
    row.append(name, drop);
    box.append(row);
  }
}

function watchPairing(api: Api, settings: Settings) {
  const panel = $("pairRequests");
  const feedback = $("pairStatus");
  let active: { id: string; commit: string; pub: string; privateKey: CryptoKey } | undefined;
  let polling = false;
  let rows = "";
  const timer = setInterval(() => void poll(), 2000);

  const message = (text: string, error = false) => {
    feedback.textContent = text;
    feedback.className = text ? (error ? "error" : "muted") : "hidden";
  };
  const display = (children: HTMLElement[]) => {
    panel.replaceChildren(...children);
    panel.classList.toggle("hidden", !children.length);
  };
  const reset = (text: string, error = false) => {
    active = undefined;
    rows = "";
    display([]);
    message(text, error);
  };
  const fail = (e: unknown) => {
    if (e instanceof HttpError && (e.status === 404 || e.status === 401)) {
      if (e.status === 401) clearInterval(timer);
      reset(e.status === 404 ? "Pairing request was cancelled or expired." : e.message, true);
    } else message((e as Error).message, true);
  };
  const action = (text: string, run: () => Promise<void>, primary = false) => {
    const button = document.createElement("button");
    button.textContent = text;
    if (primary) button.className = "primary";
    button.onclick = async () => {
      if (polling) return;
      polling = true;
      button.disabled = true;
      try { await run(); } catch (e) { fail(e); }
      finally { button.disabled = false; polling = false; }
      void poll();
    };
    return button;
  };
  const accept = async (id: string) => {
    const request = await api.getPair(id);
    if (request.id !== id || request.state !== "waiting" || Date.now() >= request.expires) {
      throw new Error("This pairing request is no longer waiting.");
    }
    active = { id, commit: request.commit, ...await generatePairKeys() };
    rows = "";
    display([]);
    message("Waiting for the new device to reveal its key…");
    await api.changePair(id, "accept", active.pub);
  };
  const poll = async () => {
    if (polling) return;
    polling = true;
    try {
      if (!active) {
        const { requests } = await api.pairRequests().catch((e) => {
          if (!(e instanceof HttpError && e.status === 404)) throw e;
          // A relay predating approve-to-pair still supports the normal popup.
          clearInterval(timer);
          return { requests: [] };
        });
        const waiting = requests.filter((p) => p.state === "waiting" && p.expires > Date.now());
        const nextRows = JSON.stringify(waiting);
        if (rows === nextRows) return;
        rows = nextRows;
        display(waiting.map(({ id, name }) => {
          const banner = document.createElement("div");
          banner.className = "row";
          const label = document.createElement("span");
          label.textContent = `New device wants to join: ${name}`;
          banner.append(label, action("Accept", () => accept(id), true));
          if (!inTab) {
            // A tab stays open when the user switches to another browser to read the code.
            banner.append(action("Accept in tab", async () => {
              await ext.tabs.create({ url: ext.runtime.getURL(`popup.html#tab&pair=${encodeURIComponent(id)}`) });
              window.close();
            }));
          }
          return banner;
        }));
        return;
      }

      const p = active;
      const request = await api.getPair(p.id);
      if (request.id !== p.id || request.commit !== p.commit) {
        display([]);
        throw new Error("Pairing commitment changed.");
      }
      if (request.state === "waiting") {
        await api.changePair(p.id, "accept", p.pub);
        return;
      }
      if (request.approverPub !== p.pub) {
        reset("Another device accepted this pairing request.", true);
        return;
      }
      if (request.state === "done") { reset("Pairing request completed."); return; }
      const reject = async () => {
        await api.deletePair(p.id);
        reset("Pairing request rejected.");
      };
      if (request.state === "accepted") {
        if (rows !== "accepted") {
          const row = document.createElement("div");
          row.className = "row";
          row.append(action("Reject", reject));
          display([row]);
          rows = "accepted";
        }
        message("Waiting for the new device to reveal its key…");
        return;
      }
      const newPub = request.newPub;
      if (!newPub || await pairCommit(newPub) !== p.commit) {
        const row = document.createElement("div");
        row.append(action("Reject", reject));
        display([row]);
        rows = "";
        throw new Error("The new device key does not match its commitment.");
      }
      if (rows === newPub) return;
      const key = await derivePairKey(p.privateKey, newPub);
      const code = await pairCheckCode(newPub, p.pub);
      const row = document.createElement("div");
      row.className = "row";
      const question = document.createElement("span");
      question.textContent = `Does the new device show ${code}?`;
      row.append(question, action("Approve", async () => {
        const s = await getSettings();
        if (s.deviceId !== settings.deviceId || s.relay !== settings.relay || s.token !== settings.token || s.key !== settings.key || !s.key) {
          reset("This browser's setup changed.", true);
          return;
        }
        const box = await sealPairBox(key, p.id, b64decode(s.key));
        await api.changePair(p.id, "key", box);
        reset("Approved.");
      }, true), action("Reject", reject));
      display([row]);
      rows = newPub;
      message("");
    } catch (e) { fail(e); }
    finally { polling = false; }
  };

  ext.runtime.onMessage.addListener((msg) => { if (msg?.type === "pair") void poll(); });
  const requested = inTab && locationParams.get("pair");
  if (requested) {
    history.replaceState(null, "", "#tab");
    polling = true;
    void accept(requested).catch(fail).finally(() => { polling = false; void poll(); });
  } else void poll();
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
  const preview = p?.type === "file" ? thumbUrl(p.file.thumb) : undefined;
  if (preview) {
    const img = document.createElement("img");
    img.src = preview;
    img.alt = "";
    img.className = "thumb";
    icon.append(img);
    li.classList.add("has-thumb");
  } else icon.textContent = p ? ICON[p.type] : "⚠";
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
    else if (p.type === "link" && isWebUrl(p.url)) { await ext.tabs.create({ url: p.url }); }
    else if (p.type === "link") { await navigator.clipboard.writeText(p.url); flash(li, "Copied ✓"); }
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
