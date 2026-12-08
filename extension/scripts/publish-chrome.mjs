// Uploads dist/selfpush-chrome-<version>.zip to the Chrome Web Store and submits it for review.
// Uses the Chrome Web Store API v2.
//   CHROME_API_JSON = path to {"client_id","client_secret","refresh_token","publisher_id"}
//   CHROME_ITEM_ID  = the extension's item id
// Optional: --no-publish (upload only), --zip <path>.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const root = fileURLToPath(new URL("..", import.meta.url));
const args = process.argv.slice(2);
const credPath = process.env.CHROME_API_JSON;
const itemId = process.env.CHROME_ITEM_ID;
if (!credPath || !itemId) {
  console.error("Set CHROME_API_JSON (path to credentials JSON) and CHROME_ITEM_ID.");
  process.exit(1);
}
const cred = JSON.parse(readFileSync(credPath, "utf8").replace(/^﻿/, ""));
for (const k of ["client_id", "client_secret", "refresh_token", "publisher_id"]) {
  if (!cred[k]) { console.error(`${credPath} is missing "${k}"`); process.exit(1); }
}
const version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
const zipArg = args.indexOf("--zip");
const zipPath = zipArg >= 0 ? args[zipArg + 1] : join(root, "dist", `selfpush-chrome-${version}.zip`);
const zip = readFileSync(zipPath);

async function check(res, what) {
  const text = await res.text();
  if (!res.ok) throw new Error(`${what} failed: ${res.status} ${text}`);
  return text ? JSON.parse(text) : {};
}

const tok = await check(await fetch("https://oauth2.googleapis.com/token", {
  method: "POST",
  headers: { "Content-Type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams({
    client_id: cred.client_id, client_secret: cred.client_secret,
    refresh_token: cred.refresh_token, grant_type: "refresh_token",
  }),
}), "token refresh");
const auth = { Authorization: `Bearer ${tok.access_token}` };
const item = `publishers/${encodeURIComponent(cred.publisher_id)}/items/${encodeURIComponent(itemId)}`;
const base = "https://chromewebstore.googleapis.com";

console.log(`Uploading ${zipPath} (${zip.length} bytes)…`);
let up = await check(await fetch(`${base}/upload/v2/${item}:upload`, {
  method: "POST", headers: { ...auth, "Content-Type": "application/zip" }, body: zip,
}), "upload");
console.log("upload:", up.uploadState ?? up);
for (let i = 0; up.uploadState === "IN_PROGRESS" && i < 30; i++) {
  await new Promise((r) => setTimeout(r, 2000));
  const st = await check(await fetch(`${base}/v2/${item}:fetchStatus`, { headers: auth }), "status");
  up = { uploadState: st.lastAsyncUploadState ?? "UNKNOWN", ...st };
  console.log("upload:", up.uploadState);
}
if (up.uploadState !== "SUCCEEDED") {
  console.error("Upload did not succeed:", JSON.stringify(up, null, 2));
  process.exit(1);
}
if (args.includes("--no-publish")) { console.log("Uploaded (not submitted)."); process.exit(0); }

const pub = await check(await fetch(`${base}/v2/${item}:publish`, {
  method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: "{}",
}), "publish");
console.log("publish:", JSON.stringify(pub, null, 2));
