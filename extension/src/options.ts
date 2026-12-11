import qrcode from "qrcode-generator";
import { Api, HttpError, fetchConfig, normalizeRelay, registerDevice, type Device } from "./api.ts";
import { b64decode, b64encode, derivePairKey, generateKeyBytes, generatePairKeys, openPairBox, pairCheckCode, pairCommit, pairingUri, parsePairingUri } from "./crypto.ts";
import { discover, login, LOOPBACK_ORIGIN, LOOPBACK_REDIRECT, mayNeedLoopback, originsOf, redirectUrl } from "./oidc.ts";
import { defaultDeviceName, ext } from "./platform.ts";
import type { Msg } from "./push.ts";
import { rotationTargets } from "./rotation.ts";
import { clearCredentials, getSettings, updateSettings } from "./store.ts";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const show = (id: string, on: boolean) => $(id).classList.toggle("hidden", !on);

function info(id: string, text: string, isError = false) {
  const el = $(id);
  el.textContent = text;
  el.className = isError ? "error" : "muted";
}

async function guarded(btn: HTMLButtonElement, infoId: string, fn: () => Promise<void>) {
  btn.disabled = true;
  try { await fn(); } catch (e) { info(infoId, (e as Error).message ?? String(e), true); } finally { btn.disabled = false; }
}

/** Must run inside the click handler (user gesture) before any await. */
function requestOrigins(origins: string[]): Promise<boolean> {
  return ext.permissions.request({ origins });
}

const tellBackground = (initial = false) =>
  ext.runtime.sendMessage({ to: "bg", type: "connect", initial } satisfies Msg).catch(() => {});

async function render() {
  const s = await getSettings();
  $<HTMLInputElement>("relay").value ||= s.relay ?? "";
  $("redirect").textContent = redirectUrl();
  $("loopback").textContent = LOOPBACK_REDIRECT;
  $<HTMLInputElement>("clientId").value = s.manualClientId ?? "";
  $<HTMLInputElement>("useLoopback").checked = !!s.manualLoopback;
  $<HTMLInputElement>("deviceName").value ||= defaultDeviceName();
  if (s.issuer && $("issuer").textContent !== s.issuer) {
    $("issuer").textContent = s.issuer;
    void prepareLogin(s.issuer);
  }
  if (s.signedOutReason && !s.token) { $("banner").textContent = s.signedOutReason; show("banner", true); } else show("banner", false);

  const signedIn = !!(s.relay && s.token);
  show("secRelay", !signedIn);
  show("secLogin", !signedIn && !!s.issuer && !!s.relay);
  show("secKey", signedIn && !s.key);
  show("secReady", signedIn && !!s.key);
  if (signedIn && s.key) {
    $("readyRelay").textContent = s.relay!;
    void renderDevices();
  }
}

// ---- 1. relay ----
$<HTMLButtonElement>("connect").onclick = (ev) => {
  const raw = $<HTMLInputElement>("relay").value.trim();
  let relay: string, key: Uint8Array | undefined;
  try {
    if (raw.startsWith("selfpush:")) {
      const p = parsePairingUri(raw);
      relay = normalizeRelay(p.server);
      key = p.key;
    } else relay = normalizeRelay(raw);
  } catch (e) { info("relayInfo", (e as Error).message, true); return; }
  const perm = requestOrigins(originsOf(relay));
  void guarded(ev.currentTarget as HTMLButtonElement, "relayInfo", async () => {
    if (!(await perm)) throw new Error("Permission to access the relay was denied.");
    info("relayInfo", "Contacting relay…");
    const cfg = await fetchConfig(relay);
    if (!cfg.issuer) throw new Error("The relay did not report a login provider.");
    const prev = await getSettings();
    await updateSettings({
      relay, issuer: cfg.issuer,
      ...(key ? { key: b64encode(key), oldKeys: undefined, wrongKeyNotified: false } : prev.relay && prev.relay !== relay ? { key: undefined } : {}),
    });
    info("relayInfo", `Relay OK (pushes kept ${cfg.retentionDays} days).${key ? " Key taken from the pairing code." : ""}`);
    await render();
  });
};

// ---- 2. login ----
// Origins of the login provider's endpoints. Discovery is fetched (via CORS) when the
// login section is shown, so the click handler can request all of them synchronously:
// permissions.request() needs the click's user gesture.
let loginOrigins: string[] = [];
let autoLoopback = true; // may dynamic registration end up with the loopback redirect?
async function prepareLogin(issuer: string) {
  loginOrigins = originsOf(issuer);
  autoLoopback = await mayNeedLoopback(issuer);
  try {
    const d = await discover(issuer);
    loginOrigins = originsOf(issuer, d.authorization_endpoint, d.token_endpoint, d.registration_endpoint);
  } catch { /* no CORS on discovery: the issuer origin permission will cover it */ }
}

$<HTMLButtonElement>("login").onclick = (ev) => {
  // Loopback logins read the redirect URL from a normal tab: needs http://127.0.0.1/* access.
  const manualId = $<HTMLInputElement>("clientId").value.trim();
  const loop = manualId ? $<HTMLInputElement>("useLoopback").checked : autoLoopback;
  const perm = requestOrigins(loop ? [...loginOrigins, LOOPBACK_ORIGIN] : loginOrigins);
  void guarded(ev.currentTarget as HTMLButtonElement, "loginInfo", async () => {
    if (!(await perm)) throw new Error("Permission to access the login provider was denied.");
    const manual = $<HTMLInputElement>("clientId").value.trim();
    await updateSettings({ manualClientId: manual || undefined, manualLoopback: $<HTMLInputElement>("useLoopback").checked || undefined });
    const s = await getSettings();
    info("loginInfo", "Opening login window…");
    const d = await discover(s.issuer!);
    const sso = await login(d);
    info("loginInfo", "Registering this browser…");
    const name = $<HTMLInputElement>("deviceName").value.trim() || defaultDeviceName();
    const reg = await registerDevice(s.relay!, sso, name);
    await updateSettings({ token: reg.token, deviceId: reg.id, signedOutReason: undefined, lastCreated: undefined });
    info("loginInfo", "");
    await render();
    if ((await getSettings()).key) await tellBackground(true);
  });
};

// ---- 3. key ----
async function setKey(raw: Uint8Array) {
  await updateSettings({ key: b64encode(raw), oldKeys: undefined, wrongKeyNotified: false, lastCreated: undefined });
  await ext.storage.local.set({ history: [] });
  show("pairBox", false);
  await render();
  await tellBackground(true);
}
$<HTMLButtonElement>("genKey").onclick = (ev) => guarded(ev.currentTarget as HTMLButtonElement, "keyInfo", async () => {
  if (!confirm("Create a new key? Only do this if no other device is paired yet; other devices must then be paired with this browser's code.")) return;
  await setKey(generateKeyBytes());
});
$<HTMLButtonElement>("useKey").onclick = (ev) => guarded(ev.currentTarget as HTMLButtonElement, "keyInfo", async () => {
  const p = parsePairingUri($<HTMLInputElement>("pairUri").value.trim());
  const s = await getSettings();
  if (s.relay && normalizeRelay(p.server) !== s.relay) {
    if (!confirm(`This code is for ${p.server}, but this browser uses ${s.relay}. Use the key anyway?`)) return;
  }
  $<HTMLInputElement>("pairUri").value = "";
  await setKey(p.key);
});

interface NewPair {
  api: Api;
  id: string;
  expires: number;
  deviceId: string | undefined;
  pub: string;
  privateKey: CryptoKey;
  commit: string;
  approverPub?: string;
  key?: CryptoKey;
}
let pairing: NewPair | undefined;
let pairTimer: ReturnType<typeof setInterval> | undefined;
let pairBusy = false;
let pairCancelling = false;
const waitingForApproval = "Open selfpush on your phone or another browser and approve this device";

function setPairControls(active: boolean) {
  for (const id of ["startPair", "genKey", "useKey"]) $<HTMLButtonElement>(id).disabled = active;
  show("cancelPair", active);
}

function finishPair(message: string, error = false) {
  pairing = undefined;
  clearInterval(pairTimer);
  setPairControls(false);
  info("pairInfo", message, error);
  show("pairInfo", !!message);
}

async function pollPair() {
  const p = pairing;
  if (!p || pairBusy || pairCancelling) return;
  pairBusy = true;
  try {
    if (Date.now() >= p.expires) { finishPair("Pairing request expired.", true); return; }
    const request = await p.api.getPair(p.id);
    if (pairing !== p || pairCancelling) return;
    if (request.id !== p.id || request.commit !== p.commit) throw new Error("Pairing request changed.");
    if (request.state === "waiting") return;
    if (!request.approverPub || (p.approverPub && p.approverPub !== request.approverPub)) throw new Error("Approver key changed.");
    p.approverPub = request.approverPub;
    p.key ??= await derivePairKey(p.privateKey, p.approverPub);
    if (request.state === "accepted") {
      await p.api.changePair(p.id, "reveal", p.pub);
    } else if (request.newPub !== p.pub) {
      throw new Error("New device key changed.");
    }
    const code = await pairCheckCode(p.pub, p.approverPub);
    info("pairInfo", `Check code: ${code}`);
    if (request.state !== "done") return;
    if (!request.box) throw new Error("Pairing key was missing.");
    const raw = await openPairBox(p.key, p.id, request.box);
    const s = await getSettings();
    if (pairing !== p || pairCancelling) return;
    if (!s.token || s.relay !== p.api.relay || s.deviceId !== p.deviceId || s.key) {
      finishPair("This browser's setup changed.", true);
      return;
    }
    $<HTMLButtonElement>("cancelPair").disabled = true;
    try { await setKey(raw); } finally { $<HTMLButtonElement>("cancelPair").disabled = false; }
    finishPair("");
    show("paired", true);
    await p.api.deletePair(p.id).catch((e) => console.warn("selfpush: pairing cleanup", e));
  } catch (e) {
    if (pairing !== p || pairCancelling) return;
    if (e instanceof HttpError && e.status === 404) finishPair("Pairing request was rejected, cancelled or expired.", true);
    else if (e instanceof HttpError && e.status === 401) finishPair(e.message, true);
    else if (!(e instanceof HttpError && e.status === 409)) info("pairInfo", (e as Error).message, true);
  } finally {
    pairBusy = false;
  }
}

$("startPair").onclick = async () => {
  if (pairing || pairBusy) return;
  pairBusy = true;
  setPairControls(true);
  $<HTMLButtonElement>("cancelPair").disabled = true;
  $("keyInfo").textContent = "";
  info("pairInfo", "Creating pairing request…");
  try {
    const s = await getSettings();
    const api = Api.from(s);
    const name = (await api.devices()).find((d) => d.id === s.deviceId)?.name || defaultDeviceName();
    const keys = await generatePairKeys();
    const commit = await pairCommit(keys.pub);
    const { id, expires } = await api.createPair(commit, name);
    pairing = { api, id, expires, deviceId: s.deviceId, commit, ...keys };
    info("pairInfo", waitingForApproval);
    pairTimer = setInterval(() => void pollPair(), 2000);
  } catch (e) {
    finishPair((e as Error).message, true);
  } finally {
    pairBusy = false;
    $<HTMLButtonElement>("cancelPair").disabled = false;
  }
  void pollPair();
};

$<HTMLButtonElement>("cancelPair").onclick = async (ev) => {
  const p = pairing;
  if (!p) return;
  const button = ev.currentTarget as HTMLButtonElement;
  pairCancelling = true;
  button.disabled = true;
  try {
    await p.api.deletePair(p.id);
    finishPair("");
  } catch (e) {
    info("pairInfo", (e as Error).message, true);
  } finally {
    pairCancelling = false;
    button.disabled = false;
  }
};

ext.runtime.onMessage.addListener((msg) => {
  if (msg?.type === "pair" && pairing && msg.id === pairing.id) void pollPair();
});

// ---- ready ----
$<HTMLButtonElement>("showPair").onclick = async () => {
  const box = $("pairBox");
  if (!box.classList.contains("hidden")) { show("pairBox", false); return; }
  const s = await getSettings();
  const uri = pairingUri(s.relay!, b64decode(s.key!));
  const qr = qrcode(0, "M");
  qr.addData(uri);
  qr.make();
  $<HTMLImageElement>("qr").src = qr.createDataURL(5, 4);
  $("pairText").textContent = uri;
  show("pairBox", true);
};
$("copyPair").onclick = () => navigator.clipboard.writeText($("pairText").textContent ?? "");
$("changeKey").onclick = async () => {
  if (!confirm("Replace the encryption key of this browser? It must match your other devices.")) return;
  await updateSettings({ key: undefined });
  show("paired", false);
  await render();
};
$<HTMLButtonElement>("signOut").onclick = async () => {
  if (!confirm("Sign out and revoke this browser?")) return;
  const s = await getSettings();
  try { await Api.from(s).revokeDevice("me"); } catch { /* revoked already / offline */ }
  await clearCredentials();
  show("paired", false);
  await render();
};

/**
 * Rolls a new key to the remaining devices (never to `exclude`) and says who got it and who must pair again. The
 * background script does the roll, one key task at a time, so it can't race a key arriving from another device.
 */
async function roll(reason: string, exclude: string[] = []) {
  info("devicesInfo", "Rolling a new key…");
  const r = (await ext.runtime.sendMessage({ to: "bg", type: "roll", exclude } satisfies Msg)) as
    { ok: boolean; error?: string; sent: Device[]; missing: Device[] } | undefined;
  if (!r?.ok) throw new Error(r?.error ?? "Rolling a new key failed.");
  const { sent, missing } = r;
  const names = (l: { name: string }[]) => l.map((d) => `"${d.name}"`).join(", ");
  let text = `${reason} New key sent to ${sent.length ? names(sent) : "no other device"}.`;
  if (missing.length) text += ` ${names(missing)} can't take a new key yet (older app or not opened since), so pair ${missing.length === 1 ? "it" : "them"} again with this browser's pairing code.`;
  info("devicesInfo", text, missing.length > 0);
}

$<HTMLButtonElement>("rollKey").onclick = (ev) => guarded(ev.currentTarget as HTMLButtonElement, "devicesInfo", async () => {
  if (!confirm("Roll a new encryption key? Your other devices get it automatically; devices with an older app must be paired again.")) return;
  await roll("Done.");
  await renderDevices();
});

async function renderDevices() {
  const s = await getSettings();
  const ul = $("devices");
  try {
    const devs = await Api.from(s).devices();
    const { missing } = await rotationTargets(s, devs);
    ul.replaceChildren(...devs.map((d) => {
      const li = document.createElement("li");
      const label = document.createElement("span");
      label.textContent = `${d.name} (${d.kind})${d.id === s.deviceId ? " – this browser" : ""}`;
      const meta = document.createElement("span");
      meta.className = "muted";
      meta.textContent = ` since ${new Date(d.created).toLocaleDateString()}`;
      label.append(meta);
      if (missing.some((m) => m.id === d.id)) {
        const warn = document.createElement("span");
        warn.className = "muted";
        warn.textContent = " · needs to be paired again after a key change";
        warn.title = "This device hasn't published a key for key rotation yet (older app, or it hasn't been online since the last key change).";
        label.append(warn);
      }
      const b = document.createElement("button");
      b.textContent = "Revoke";
      b.className = "danger";
      b.onclick = async () => {
        const self = d.id === s.deviceId;
        if (!confirm(self ? `Revoke this browser? It will be signed out.`
          : `Revoke "${d.name}"? It will be signed out, and your other devices get a new encryption key, so a copy of the old key can't read new pushes.`)) return;
        if (self) {
          await Api.from(s).revokeDevice(d.id).catch(() => {});
          await clearCredentials("You revoked this browser.");
          await render();
          return;
        }
        await guarded(b, "devicesInfo", async () => {
          // A device that is still signed in must not get the new key, so a failed revoke stops here.
          try { await Api.from(s).revokeDevice(d.id); } catch (e) {
            throw new Error(`Couldn't revoke "${d.name}" (${(e as Error).message ?? e}). No new key was rolled; try again.`);
          }
          await roll(`"${d.name}" was revoked.`, [d.id]);
        });
        await renderDevices();
      };
      li.append(label, b);
      return li;
    }));
  } catch (e) {
    ul.textContent = (e as Error).message;
    if ((e as { status?: number }).status === 401) await render();
  }
}

ext.storage.onChanged.addListener((c, area) => { if (area === "local" && c.settings) void render(); });
void render();
