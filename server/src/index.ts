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
    // CORS: auth is a bearer token (never cookies), so any origin is safe.
    const cors = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
      "Access-Control-Allow-Headers": "Authorization, Content-Type, Range",
      "Access-Control-Expose-Headers": "Content-Range, Content-Length, ETag",
      "Access-Control-Max-Age": "86400",
    };
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    const hub = env.HUB.get(env.HUB.idFromName("hub"));
    const res = await hub.fetch(req);
    if (res.status === 101) return res;
    const out = new Response(res.body, res);
    for (const [k, v] of Object.entries(cors)) out.headers.set(k, v);
    return out;
  },
} satisfies ExportedHandler<Env>;
