// Builds dist/chrome and dist/firefox (and with --zip, dist/selfpush-<target>-<version>.zip).
import * as esbuild from "esbuild";
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { zipSync } from "./zip.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const zip = process.argv.includes("--zip");

function manifest(target) {
  const m = {
    manifest_version: 3,
    name: "selfpush",
    short_name: "selfpush",
    version: pkg.version,
    description: "Send notes, links and files between your browsers and phone through your own end-to-end encrypted relay.",
    icons: { 16: "icons/icon-16.png", 32: "icons/icon-32.png", 48: "icons/icon-48.png", 128: "icons/icon-128.png" },
    action: { default_title: "selfpush", default_popup: "popup.html", default_icon: { 16: "icons/icon-16.png", 32: "icons/icon-32.png" } },
    options_ui: { page: "options.html", open_in_tab: true },
    permissions: ["storage", "notifications", "contextMenus", "downloads", "identity", "alarms", "clipboardWrite", "activeTab"],
    optional_host_permissions: ["https://*/*", "http://127.0.0.1/*"],
    content_security_policy: { extension_pages: "script-src 'self'; object-src 'self'" },
  };
  if (target === "chrome") {
    m.background = { service_worker: "background.js" };
    m.permissions.push("offscreen");
    m.minimum_chrome_version = "116";
  } else {
    m.background = { scripts: ["background.js"] };
    m.browser_specific_settings = {
      gecko: {
        id: "selfpush@kaan88.github.io",
        strict_min_version: "140.0",
        data_collection_permissions: { required: ["none"] },
      },
      gecko_android: { strict_min_version: "142.0" },
    };
  }
  return m;
}

const files = (dir) => readdirSync(dir).flatMap((f) => {
  const p = join(dir, f);
  return statSync(p).isDirectory() ? files(p) : [p];
});

for (const target of ["chrome", "firefox"]) {
  const out = join(root, "dist", target);
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  const entries = ["background", "popup", "options", ...(target === "chrome" ? ["offscreen"] : [])];
  await esbuild.build({
    entryPoints: Object.fromEntries(entries.map((e) => [e, join(root, "src", `${e}.ts`)])),
    outdir: out,
    bundle: true,
    format: "iife",
    target: target === "chrome" ? "chrome116" : "firefox140",
    define: { __TARGET__: JSON.stringify(target) },
    minify: false, // readable code for store review
    sourcemap: false,
    legalComments: "inline",
    logLevel: "warning",
  });
  cpSync(join(root, "static"), out, {
    recursive: true,
    filter: (src) => target === "chrome" || !src.endsWith("offscreen.html"),
  });
  writeFileSync(join(out, "manifest.json"), JSON.stringify(manifest(target), null, 2));
  if (zip) {
    const entriesZ = files(out).map((p) => [relative(out, p).split(String.fromCharCode(92)).join("/"), readFileSync(p)]);
    const zf = join(root, "dist", `selfpush-${target}-${pkg.version}.zip`);
    writeFileSync(zf, zipSync(entriesZ));
    console.log("packaged", relative(root, zf));
  } else {
    console.log("built", relative(root, out));
  }
}

// Source archive for AMO review (the add-on is bundled from TypeScript).
if (zip) {
  const repo = join(root, "..");
  const pick = [
    ...["src", "static", "scripts", "test", "store"].flatMap((d) => files(join(root, d))),
    ...["package.json", "package-lock.json", "tsconfig.json", "README.md", ".gitignore"].map((f) => join(root, f)),
    join(repo, "spec", "crypto.ts"), join(repo, "spec", "vectors.json"), join(repo, "LICENSE"),
  ];
  const entriesS = pick.map((p) => [relative(repo, p).split(String.fromCharCode(92)).join("/"), readFileSync(p)]);
  writeFileSync(join(root, "dist", "source.zip"), zipSync(entriesS));
  console.log("packaged dist/source.zip (for AMO review)");
}
