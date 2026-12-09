/**
 * The HTTP API. Two kinds of key:
 *   - account API key (mps_acct_...): the person managing inboxes and domains
 *   - inbox token (mps_inbox_...): one agent using one inbox, through the
 *     provider contract v0 that the Mailpact MCP server's http-api adapter speaks
 */
import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import type { Account, Inbox, StoredMessage } from "./db.js";
import { policyUrl, recordsFor } from "./dns.js";
import type { MailService } from "./service.js";
import { ApiError } from "./util.js";

type Handler = (ctx: Ctx) => Promise<unknown> | unknown;
interface Ctx {
  req: IncomingMessage;
  res: ServerResponse;
  params: string[];
  query: URLSearchParams;
  ip: string;
  body: () => Promise<Record<string, unknown>>;
  account: () => Account;
  inbox: () => Inbox;
}

interface Route {
  method: string;
  pattern: RegExp;
  handler: Handler;
}

/** A raw response (not JSON). */
class Raw {
  constructor(
    readonly status: number,
    readonly contentType: string,
    readonly body: Buffer | string,
    readonly headers: Record<string, string> = {},
  ) {}
}

function summary(m: StoredMessage) {
  return {
    id: m.id,
    ...(m.from_addr ? { from: m.from_addr } : {}),
    ...(m.subject !== null ? { subject: m.subject } : {}),
    ...(m.date ? { date: new Date(m.date).toString() !== "Invalid Date" ? new Date(m.date).toISOString() : m.date } : {}),
    seen: m.seen,
    size: m.size,
    received_at: new Date(m.created_at).toISOString(),
    mailpact: m.conformance,
  };
}

function inboxView(i: Inbox) {
  return {
    id: i.id,
    address: i.address,
    display_name: i.display_name,
    status: i.status,
    ...(i.pause_reason ? { pause_reason: i.pause_reason } : {}),
    accepts: i.accepts,
    created_at: new Date(i.created_at).toISOString(),
  };
}

export function createApi(svc: MailService): Server {
  const cfg = svc.cfg;
  const routes: Route[] = [];
  const on = (method: string, path: string, handler: Handler) => {
    const pattern = new RegExp(`^${path.replace(/:[a-z]+/g, "([^/]+)")}$`);
    routes.push({ method, pattern, handler });
  };
  const maxBody = Math.ceil(cfg.limits.maxMessageBytes * 1.4) + 64 * 1024;

  // Public -------------------------------------------------------------------
  on("GET", "/", () => ({
    service: cfg.serviceName,
    status: "prototype",
    domain: cfg.serviceDomain,
    mailpact: "0.1",
    limits: cfg.limits,
    docs: "https://github.com/rektyrekt/mailpact/tree/main/service",
    abuse: `abuse@${cfg.serviceDomain}`,
  }));
  on("GET", "/healthz", () => ({ ok: true }));
  on("GET", "/\\.well-known/mailpact\\.json", () => policyDoc(cfg.serviceDomain));
  on("GET", "/v0/policy/:domain/mailpact\\.json", (c) => policyDoc(decodeURIComponent(c.params[0]!)));
  on("GET", "/v0/policy/:domain/mailpact-keys\\.json", (c) => {
    const k = svc.keys(decodeURIComponent(c.params[0]!).toLowerCase());
    if (!k) throw new ApiError(404, "not_found", "This service does not host that domain");
    return new Raw(200, "application/json", JSON.stringify(k, null, 2), { "cache-control": "max-age=3600", "access-control-allow-origin": "*" });
  });
  function policyDoc(domain: string) {
    const p = svc.policy(domain.toLowerCase());
    if (!p) throw new ApiError(404, "not_found", "This service does not host that domain");
    return new Raw(200, "application/json", JSON.stringify(p, null, 2), { "cache-control": "max-age=3600", "access-control-allow-origin": "*" });
  }
  on("POST", "/v0/accounts", async (c) => {
    const { account, apiKey } = await svc.signup(await c.body(), c.ip);
    c.res.statusCode = 201;
    return {
      account_id: account.id,
      owner_email: account.owner_email,
      status: account.status,
      api_key: apiKey,
      note: "Keep api_key secret: it is shown only now. We emailed a 6-digit code to owner_email; send it to POST /v0/accounts/verify to lift the lower new-account limits.",
    };
  });
  on("POST", "/v0/abuse", async (c) => {
    c.res.statusCode = 202;
    return { ...svc.report(await c.body(), c.ip), note: "Thank you. An operator will look at this report." };
  });

  // Account ------------------------------------------------------------------
  on("POST", "/v0/accounts/verify", async (c) => {
    const a = svc.verifyAccount(c.account(), (await c.body()).code);
    return { account_id: a.id, status: a.status };
  });
  on("GET", "/v0/account", (c) => {
    const a = c.account();
    return { account_id: a.id, owner_email: a.owner_email, owner_name: a.owner_name, status: a.status, inboxes: svc.store.inboxesOf(a.id).map((i) => ({ ...inboxView(i), usage: svc.usage(i) })) };
  });
  on("POST", "/v0/inboxes", async (c) => {
    const { inbox, token } = svc.createInbox(c.account(), await c.body());
    c.res.statusCode = 201;
    return {
      ...inboxView(inbox),
      token,
      note: "Give token to your agent (for example the Mailpact MCP server's http-api mailbox). It is shown only now; POST /v0/inboxes/{id}/token makes a new one.",
      mcp_mailbox: { type: "http-api", baseUrl: cfg.publicBaseUrl, token: { env: "MAIL_API_TOKEN" } },
    };
  });
  on("GET", "/v0/inboxes", (c) => ({ inboxes: svc.store.inboxesOf(c.account().id).map(inboxView) }));
  on("GET", "/v0/inboxes/:id", (c) => {
    const i = svc.ownInbox(c.account(), c.params[0]!);
    return { ...inboxView(i), usage: svc.usage(i), stopped_recipients: svc.store.suppressions(i.id).length };
  });
  on("DELETE", "/v0/inboxes/:id", (c) => {
    svc.deleteInbox(c.account(), c.params[0]!);
    return { deleted: true, note: "The address is retired and will not be given to anyone else." };
  });
  on("POST", "/v0/inboxes/:id/token", (c) => ({ token: svc.rotateToken(c.account(), c.params[0]!), note: "The old token stops working now." }));
  on("PUT", "/v0/inboxes/:id/accepts", async (c) => inboxView(svc.setAccepts(c.account(), c.params[0]!, (await c.body()).accepts)));
  on("PUT", "/v0/inboxes/:id/signing-keys", async (c) => {
    const i = svc.ownInbox(c.account(), c.params[0]!);
    const keys = svc.setSigningKeys(c.account(), i.id, (await c.body()).keys);
    return { keys, published_at: `${cfg.publicBaseUrl}/v0/policy/${i.domain}/mailpact-keys.json` };
  });
  on("GET", "/v0/inboxes/:id/suppressions", (c) => ({ suppressions: svc.store.suppressions(svc.ownInbox(c.account(), c.params[0]!).id) }));
  on("POST", "/v0/domains", async (c) => {
    const { domain, records } = await svc.addDomain(c.account(), (await c.body()).domain);
    c.res.statusCode = 201;
    return { domain: domain.name, status: domain.status, records, next: `Add the required records at your DNS provider, then POST /v0/domains/${domain.name}/verify` };
  });
  on("GET", "/v0/domains", (c) => ({ domains: svc.store.domainsOf(c.account().id).map((d) => ({ domain: d.name, status: d.status })) }));
  on("GET", "/v0/domains/:domain", (c) => {
    const d = svc.ownDomain(c.account(), decodeURIComponent(c.params[0]!).toLowerCase());
    return { domain: d.name, status: d.status, records: recordsFor(cfg, d), policy: policyUrl(cfg, d.name) };
  });
  on("POST", "/v0/domains/:domain/verify", async (c) => {
    const r = await svc.verifyDomain(c.account(), decodeURIComponent(c.params[0]!).toLowerCase());
    return { domain: r.domain.name, status: r.domain.status, verified: r.verified, checks: r.checks };
  });
  on("DELETE", "/v0/domains/:domain", (c) => {
    svc.deleteDomain(c.account(), decodeURIComponent(c.params[0]!).toLowerCase());
    return { deleted: true };
  });

  // Inbox (provider contract v0) --------------------------------------------------
  on("GET", "/v0/me", (c) => {
    const i = c.inbox();
    return { ...inboxView(i), usage: svc.usage(i) };
  });
  on("POST", "/v0/messages", async (c) => {
    const i = c.inbox();
    const b = await c.body();
    if (typeof b.raw !== "string") throw new ApiError(400, "invalid_raw", "raw must be the whole RFC 5322 message, base64-encoded");
    const out = await svc.send(i, Buffer.from(b.raw, "base64"), { from: b.from, to: b.to });
    return { accepted: out.accepted, rejected: out.rejected, id: out.id, ...(Object.keys(out.reasons).length ? { reasons: out.reasons } : {}), usage: svc.usage(svc.store.inbox(i.id)!) };
  });
  on("GET", "/v0/messages", (c) => {
    const i = c.inbox();
    const limit = Math.max(1, Math.min(200, parseInt(c.query.get("limit") ?? "20", 10) || 20));
    return { messages: svc.store.listMessages(i.id, "in", limit, c.query.get("unseen") === "true").map(summary) };
  });
  on("GET", "/v0/sent", (c) => {
    const i = c.inbox();
    const limit = Math.max(1, Math.min(200, parseInt(c.query.get("limit") ?? "20", 10) || 20));
    return { messages: svc.store.listMessages(i.id, "out", limit, false).map((m) => ({ ...summary(m), to: m.recipients })) };
  });
  on("GET", "/v0/messages/:id/raw", (c) => {
    const raw = svc.store.messageRaw(c.inbox().id, decodeURIComponent(c.params[0]!));
    if (!raw) throw new ApiError(404, "not_found", "No such message");
    return new Raw(200, "message/rfc822", Buffer.from(raw));
  });
  on("POST", "/v0/messages/:id/seen", (c) => {
    if (!svc.store.markSeen(c.inbox().id, decodeURIComponent(c.params[0]!))) throw new ApiError(404, "not_found", "No such message");
    return new Raw(204, "text/plain", "");
  });

  // Plumbing -----------------------------------------------------------------
  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://x");
      const route = routes.find((r) => r.method === req.method && r.pattern.test(url.pathname));
      if (!route) {
        const any = routes.some((r) => r.pattern.test(url.pathname));
        throw new ApiError(any ? 405 : 404, any ? "method_not_allowed" : "not_found", any ? "Method not allowed" : "Not found");
      }
      const params = route.pattern.exec(url.pathname)!.slice(1);
      const fwd = cfg.trustProxy ? String(req.headers["x-forwarded-for"] ?? "").split(",")[0]?.trim() : "";
      const ip = fwd || req.socket.remoteAddress || "unknown";
      const bearer = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? "")?.[1] ?? "";
      const ctx: Ctx = {
        req,
        res,
        params,
        query: url.searchParams,
        ip,
        body: () => readJson(req, maxBody),
        account: () => {
          const a = bearer.startsWith("mps_acct_") ? svc.accountForKey(bearer) : undefined;
          if (!a) throw new ApiError(401, "unauthorized", "Send your account API key: Authorization: Bearer mps_acct_...");
          if (a.status === "suspended") throw new ApiError(403, "suspended", "This account is suspended");
          return a;
        },
        inbox: () => {
          const i = bearer.startsWith("mps_inbox_") ? svc.inboxForToken(bearer) : undefined;
          if (!i) throw new ApiError(401, "unauthorized", "Send the inbox token: Authorization: Bearer mps_inbox_...");
          return i;
        },
      };
      const out = await route.handler(ctx);
      if (out instanceof Raw) {
        res.writeHead(out.status, { "content-type": out.contentType, ...out.headers });
        res.end(out.body);
        return;
      }
      res.setHeader("content-type", "application/json");
      res.setHeader("cache-control", "no-store");
      res.end(JSON.stringify(out));
    } catch (e) {
      const err = e instanceof ApiError ? e : new ApiError(500, "internal", "Something went wrong on our side");
      if (!(e instanceof ApiError)) console.error(e);
      res.writeHead(err.status, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify({ error: { code: err.code, message: err.message, ...err.extra } }));
    }
  });
}

async function readJson(req: IncomingMessage, max: number): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > max) throw new ApiError(413, "too_large", "Request body too large");
    chunks.push(c as Buffer);
  }
  if (!size) return {};
  try {
    const j = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
    if (typeof j !== "object" || j === null || Array.isArray(j)) throw new Error();
    return j as Record<string, unknown>;
  } catch {
    throw new ApiError(400, "invalid_json", "The request body must be a JSON object");
  }
}
