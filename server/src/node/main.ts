// Starts the Node relay from environment variables (see docs/docker-setup.md).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { startNodeRelay } from "./server.ts";

const env = process.env;
const required = (name: string) => {
  const v = env[name]?.trim();
  if (!v) { console.error(`${name} is not set (see docs/docker-setup.md)`); process.exit(1); }
  return v;
};
const fcmFile = env.FCM_SERVICE_ACCOUNT_FILE?.trim();
const defaultWeb = fileURLToPath(new URL("../../../web/dist", import.meta.url));
const webDir = env.WEB_DIR === "" ? undefined : resolve(env.WEB_DIR ?? defaultWeb);

const relay = await startNodeRelay({
  dataDir: resolve(env.DATA_DIR ?? "./data"),
  port: Number(env.PORT ?? 8787),
  host: env.HOST ?? "0.0.0.0",
  webDir,
  config: {
    OIDC_ISSUER: required("OIDC_ISSUER"),
    ALLOWED_EMAIL: required("ALLOWED_EMAIL"),
    RETENTION_DAYS: env.RETENTION_DAYS ?? "7",
    FCM_SERVICE_ACCOUNT: fcmFile ? readFileSync(fcmFile, "utf8") : env.FCM_SERVICE_ACCOUNT || undefined,
  },
});
console.log(`selfpush relay listening on port ${relay.port}${webDir ? ", web client from " + webDir : ""}`);

const stop = () => { relay.close().then(() => process.exit(0)); };
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
