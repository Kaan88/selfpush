// Signs and submits dist/firefox to addons.mozilla.org (listed channel) via web-ext.
//   AMO_API_JSON = path to {"issuer": "user:…", "secret": "…"} (AMO API key / secret)
// The first listed submission also needs listing metadata: pass --amo-metadata store/amo-metadata.json.
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const root = fileURLToPath(new URL("..", import.meta.url));
const credPath = process.env.AMO_API_JSON;
if (!credPath) { console.error("Set AMO_API_JSON (path to {issuer, secret})."); process.exit(1); }
const cred = JSON.parse(readFileSync(credPath, "utf8").replace(/^﻿/, ""));
if (!cred.issuer || !cred.secret) { console.error(`${credPath} needs "issuer" and "secret"`); process.exit(1); }

const bin = join(root, "node_modules", ".bin", process.platform === "win32" ? "web-ext.cmd" : "web-ext");
const r = spawnSync(bin, [
  "sign", "--channel=listed",
  "--source-dir", join(root, "dist", "firefox"),
  "--artifacts-dir", join(root, "web-ext-artifacts"),
  "--upload-source-code", join(root, "dist", "source.zip"),
  ...process.argv.slice(2),
], {
  stdio: "inherit",
  shell: process.platform === "win32",
  // Credentials go through the environment, never the command line.
  env: { ...process.env, WEB_EXT_API_KEY: cred.issuer, WEB_EXT_API_SECRET: cred.secret },
});
process.exit(r.status ?? 1);
