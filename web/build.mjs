// Builds the web client into web/dist (served by the relay at "/"; any static host works too).
// Uses the esbuild that the relay or the extension already installed, so it needs no install of its own.
import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL(".", import.meta.url));
const from = ["../server/", "../extension/"].map((d) => join(root, d, "package.json")).find((p) => existsSync(p.replace("package.json", "node_modules/esbuild")));
if (!from) throw new Error("Run npm ci in server/ (or extension/) first: the web build uses its esbuild.");
const esbuild = createRequire(from)("esbuild");

const out = join(root, "dist");
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
const platform = join(root, "src", "platform.ts");
await esbuild.build({
  entryPoints: { app: join(root, "src", "app.ts") },
  outdir: out,
  bundle: true,
  format: "iife",
  target: ["chrome116", "firefox128", "safari16.4"],
  minify: true,
  legalComments: "inline",
  logLevel: "warning",
  plugins: [{
    // The shared extension modules import ./platform.ts; the web page has its own.
    name: "web-platform",
    setup(b) { b.onResolve({ filter: /\/platform\.ts$/ }, () => ({ path: platform })); },
  }],
});
cpSync(join(root, "static"), out, { recursive: true });
console.log("built web/dist");
