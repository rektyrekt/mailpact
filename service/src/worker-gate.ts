/**
 * The Worker's front door: cheap checks made before a request reaches the
 * Durable Object, so floods are turned away where they cost least. No
 * Cloudflare imports here, so it is tested on Node.
 */
import { ipBucket } from "./util.js";

/** Cloudflare's rate limiting binding (wrangler.jsonc "ratelimits"). */
export interface RateLimit {
  limit(opts: { key: string }): Promise<{ success: boolean }>;
}

export interface GateEnv {
  /** Requests per minute from one network, for everything. */
  RATE_LIMIT?: RateLimit;
  /** A much lower limit for sign-ups, abuse reports and claim pages, which can make the service send mail. */
  SIGNUP_LIMIT?: RateLimit;
  /** Web pages allowed to call /v0/waitlist from a browser (comma-separated origins). */
  MPS_SITE_ORIGINS?: string;
}

/** Answers that never reach the Durable Object (so they cost as little as possible). */
function refuse(status: number, code: string, message: string, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ error: { code, message } }), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff", ...(status === 429 ? { "retry-after": "60" } : {}), ...extra },
  });
}

// Routes that create things or can make the service send mail.
const SENSITIVE = /^\/(v0\/accounts$|v0\/agent-signup|v0\/abuse$|v0\/waitlist$|claim\/|web\/login)/;

/**
 * Checked in the Worker, before the Durable Object, so floods are turned away
 * at the cheapest point.
 */
export async function gate(req: Request, env: GateEnv): Promise<Response | undefined> {
  const url = new URL(req.url);
  // The doorway for incoming mail is only for this Worker's own email() handler.
  if (url.pathname === "/v0/inbound/raw") return refuse(404, "not_found", "Not found");
  const who = ipBucket(req.headers.get("cf-connecting-ip") ?? "unknown");
  // The homepage's waitlist form must be able to read a "too many requests" answer, so it can say "try later".
  const origin = req.headers.get("origin") ?? "";
  const cors: Record<string, string> =
    url.pathname === "/v0/waitlist" && origin && (env.MPS_SITE_ORIGINS ?? "").split(",").map((o) => o.trim()).includes(origin) ? { "access-control-allow-origin": origin, vary: "Origin" } : {};
  if (env.RATE_LIMIT && !(await env.RATE_LIMIT.limit({ key: who })).success)
    return refuse(429, "rate_limited", "Too many requests from your network. Wait a minute and try again.", cors);
  if (SENSITIVE.test(url.pathname) && req.method !== "GET" && req.method !== "OPTIONS" && env.SIGNUP_LIMIT && !(await env.SIGNUP_LIMIT.limit({ key: who })).success)
    return refuse(429, "rate_limited", "Too many sign-up or report requests from your network. Wait a minute and try again.", cors);
  return undefined;
}
