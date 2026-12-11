import { isApiPath, preflight, withCors } from "./http.ts";
import type { RelayConfig } from "./relay.ts";
export { Hub } from "./hub.ts";

export interface Env extends RelayConfig {
  HUB: DurableObjectNamespace;
  BUCKET: R2Bucket;
}

// Single user → single Durable Object instance holds all state.
export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === "/health") return new Response("ok");
    if (!isApiPath(url.pathname)) return new Response("not found", { status: 404 });
    if (req.method === "OPTIONS") return preflight();
    const hub = env.HUB.get(env.HUB.idFromName("hub"));
    const res = await hub.fetch(req);
    return res.status === 101 ? res : withCors(res);
  },
} satisfies ExportedHandler<Env>;
