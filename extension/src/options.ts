import qrcode from "qrcode-generator";
import { Api, fetchConfig, normalizeRelay, registerDevice } from "./api.ts";
import { b64decode, b64encode, generateKeyBytes, pairingUri, parsePairingUri } from "./crypto.ts";
import { discover, login, LOOPBACK_ORIGIN, LOOPBACK_REDIRECT, mayNeedLoopback, originsOf, redirectUrl } from "./oidc.ts";
import { defaultDeviceName, ext } from "./platform.ts";
import type { Msg } from "./push.ts";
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
      ...(key ? { key: b64encode(key), wrongKeyNotified: false } : prev.relay && prev.relay !== relay ? { key: undefined } : {}),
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
  await updateSettings({ key: b64encode(raw), wrongKeyNotified: false, lastCreated: undefined });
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
  await render();
};
$<HTMLButtonElement>("signOut").onclick = async () => {
  if (!confirm("Sign out and revoke this browser?")) return;
  const s = await getSettings();
  try { await Api.from(s).revokeDevice("me"); } catch { /* revoked already / offline */ }
  await clearCredentials();
  await render();
};

async function renderDevices() {
  const s = await getSettings();
  const ul = $("devices");
  try {
    const devs = await Api.from(s).devices();
    ul.replaceChildren(...devs.map((d) => {
      const li = document.createElement("li");
      const label = document.createElement("span");
      label.textContent = `${d.name} (${d.kind})${d.id === s.deviceId ? " – this browser" : ""}`;
      const meta = document.createElement("span");
      meta.className = "muted";
      meta.textContent = ` since ${new Date(d.created).toLocaleDateString()}`;
      label.append(meta);
      const b = document.createElement("button");
      b.textContent = "Revoke";
      b.className = "danger";
      b.onclick = async () => {
        if (!confirm(`Revoke "${d.name}"? It will be signed out.`)) return;
        await Api.from(s).revokeDevice(d.id).catch(() => {});
        if (d.id === s.deviceId) await clearCredentials("You revoked this browser.");
        await render();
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
