// What both relays do around the API: the health check and CORS.

// Auth is a bearer token (never cookies), so any origin is safe.
export const CORS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, Range",
  "Access-Control-Expose-Headers": "Content-Range, Content-Length, ETag",
  "Access-Control-Max-Age": "86400",
};

/** Whether a path belongs to the relay API (the rest is the web client or 404). */
export const isApiPath = (path: string) => path.startsWith("/api/") || path === "/ws";

export function withCors(res: Response): Response {
  const out = new Response(res.body, res);
  for (const [k, v] of Object.entries(CORS)) out.headers.set(k, v);
  return out;
}

export const preflight = () => new Response(null, { status: 204, headers: CORS });
