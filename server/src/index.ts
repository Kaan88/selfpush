export { Hub } from "./hub";

export interface Env {
  HUB: DurableObjectNamespace;
  BUCKET: R2Bucket;
  RETENTION_DAYS: string;
  OIDC_ISSUER: string;
  ALLOWED_EMAIL: string;
  FCM_SERVICE_ACCOUNT?: string;
}

// Single user → single Durable Object instance holds all state.
export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === "/health") return new Response("ok");
    if (!url.pathname.startsWith("/api/") && url.pathname !== "/ws") {
      return new Response("not found", { status: 404 });
    }
    const hub = env.HUB.get(env.HUB.idFromName("hub"));
    return hub.fetch(req);
  },
} satisfies ExportedHandler<Env>;
