/**
 * The HTTP API. Two kinds of key:
 *   - account API key (mps_acct_...): the person managing inboxes and domains
 *   - inbox token (mps_inbox_...): one agent using one inbox, through the
 *     provider contract v0 that the Mailpact MCP server's http-api adapter speaks
 *
 * Written against the web-standard Request and Response, so the same routes
 * serve Node (http.ts) and the Cloudflare Worker (worker.ts).
 */
import { timingSafeEqual } from "node:crypto";
import type { Account, Inbox, StoredMessage } from "./db.js";
import { policyUrl, recordsFor } from "./dns.js";
import type { MailService } from "./service.js";
import { STATUS_CSS, STATUS_HEADERS, statusPage } from "./status-page.js";
import { ApiError } from "./util.js";
import { registerWebRoutes } from "./web.js";

type Handler = (ctx: Ctx) => Promise<unknown> | unknown;
interface Ctx {
  req: Request;
  /** HTTP status for a successful answer (default 200). */
  status: number;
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
    // Owner settings (from the web inbox). Agents honour disclosure_line: false by leaving out the
    // visible "Sent by an AI agent" line; the disclosure headers are required either way.
    hold_outgoing: i.hold_outgoing,
    disclosure_line: i.disclosure_line,
    created_at: new Date(i.created_at).toISOString(),
  };
}

/** Who is calling: the client IP as the hosting layer sees it. */
export interface RequestInfo {
  ip: string;
}

export type ApiHandler = (req: Request, info: RequestInfo) => Promise<Response>;

export function createHandler(svc: MailService): ApiHandler {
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
    signups: cfg.signups,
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
    return new Raw(200, "application/json", JSON.stringify(k, null, 2), { "cache-control": "max-age=3600", "access-control-allow-origin": "*", "cross-origin-resource-policy": "cross-origin" });
  });
  function policyDoc(domain: string) {
    const p = svc.policy(domain.toLowerCase());
    if (!p) throw new ApiError(404, "not_found", "This service does not host that domain");
    return new Raw(200, "application/json", JSON.stringify(p, null, 2), { "cache-control": "max-age=3600", "access-control-allow-origin": "*", "cross-origin-resource-policy": "cross-origin" });
  }
  on("POST", "/v0/accounts", async (c) => {
    const { account, apiKey } = await svc.signup(await c.body(), c.ip);
    c.status = 201;
    return {
      account_id: account.id,
      owner_email: account.owner_email,
      status: account.status,
      api_key: apiKey,
      note: "Keep api_key secret: it is shown only now. We emailed a 6-digit code to owner_email; send it to POST /v0/accounts/verify to lift the lower new-account limits.",
    };
  });
  on("POST", "/v0/abuse", async (c) => {
    c.status = 202;
    return { ...svc.report(await c.body(), c.ip), note: "Thank you. An operator will look at this report." };
  });

  // Waitlist (the website's "Get an invite" form) ------------------------------
  // Browsers may call it only from the site's own pages (MPS_SITE_ORIGINS), without cookies.
  const cors = (c: Ctx): Record<string, string> => {
    const origin = c.req.headers.get("origin") ?? "";
    if (!(cfg.siteOrigins ?? []).includes(origin)) return {};
    return { "access-control-allow-origin": origin, "access-control-allow-methods": "POST", "access-control-allow-headers": "content-type", "access-control-max-age": "86400", "cross-origin-resource-policy": "cross-origin", vary: "Origin" };
  };
  on("OPTIONS", "/v0/waitlist", (c) => new Raw(204, "text/plain", "", cors(c)));
  on("POST", "/v0/waitlist", async (c) => {
    const headers = cors(c);
    try {
      const r = svc.joinWaitlist(await readJson(c.req, 1024), c.ip);
      return new Raw(201, "application/json", JSON.stringify({ ...r, note: "We'll email an invite code when a spot opens." }), { "cache-control": "no-store", ...headers });
    } catch (e) {
      // Errors carry the CORS headers too, so the page can show "try tomorrow".
      if (e && typeof e === "object") Object.assign(e, { headers });
      throw e;
    }
  });

  // Agent self-signup ----------------------------------------------------------
  on("GET", "/v0/agent-signup/challenge", () => svc.powChallenge());
  on("POST", "/v0/agent-signup", async (c) => {
    const r = await svc.agentSignup(await c.body(), c.ip);
    c.status = 201;
    return {
      ...inboxView(r.inbox),
      token: r.token,
      owner_email: r.account.owner_email,
      owner_confirmed: false,
      claim_expires_at: r.claimExpires,
      restrictions: {
        send_only_to: [r.account.owner_email],
        sends_per_day: cfg.limits.agentPendingSendsPerDay,
        listed_in_policy: false,
      },
      authserv_id: cfg.mailHost,
      note: `The inbox works now, with limits. We emailed ${r.account.owner_email} a link; once they confirm, the limits lift. Keep token secret: it is shown only now.`,
      mcp_mailbox: { type: "http-api", baseUrl: cfg.publicBaseUrl, token: { env: "MAIL_API_TOKEN" } },
    };
  });
  on("GET", "/claim/:token", (c) => {
    const info = svc.claimInfo(decodeURIComponent(c.params[0]!));
    const addrs = info.inboxes.map((i) => `<li><b>${esc(i.address)}</b></li>`).join("");
    const t = esc(c.params[0]!);
    return page(
      "Is this your AI agent?",
      `<p>An AI agent signed itself up for ${esc(cfg.serviceName)} and named <b>${esc(info.account.owner_email)}</b> as the person responsible for it. It took:</p><ul>${addrs}</ul>
      <p>Until you confirm, it can only email you, at most ${cfg.limits.agentPendingSendsPerDay} times a day.${info.expired ? " <b>The time to confirm has passed, so the address is stopped, but you can still confirm it now.</b>" : ""}</p>
      <form method="post" action="/claim/${t}/confirm"><button>Yes, this is my agent</button></form>
      <form method="post" action="/claim/${t}/reject"><label><input type="checkbox" name="block" value="1"> Also stop any agent from naming me again</label><br><button>This wasn't me</button></form>`,
    );
  });
  on("POST", "/claim/:token/confirm", (c) => {
    const r = svc.claimConfirm(decodeURIComponent(c.params[0]!));
    return page(
      "Confirmed",
      `<p>Thank you. ${r.inboxes.map((i) => `<b>${esc(i.address)}</b>`).join(", ")} now has the normal limits, and you are on record as its responsible person.</p>
      <p>Your account API key lets you manage your agents (new inboxes, your own domain, keys). It is shown only once, so copy it somewhere safe:</p>
      <p><code style="word-break:break-all">${esc(r.apiKey)}</code></p>`,
    );
  });
  on("POST", "/claim/:token/reject", async (c) => {
    const form = new URLSearchParams(await readText(c.req, 4096));
    const block = form.get("block") === "1";
    svc.claimReject(decodeURIComponent(c.params[0]!), block);
    return page("Removed", `<p>Done. That agent's address no longer works.${block ? " Agents can no longer sign up naming you." : ""} Thank you for telling us.</p>`);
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
    c.status = 201;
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
  on("PUT", "/v0/inboxes/:id/settings", async (c) => inboxView(svc.setInboxOptions(c.account(), c.params[0]!, await c.body())));
  on("POST", "/v0/inboxes/:id/pause", (c) => inboxView(svc.ownerPause(c.account(), c.params[0]!)));
  on("POST", "/v0/inboxes/:id/resume", (c) => inboxView(svc.ownerResume(c.account(), c.params[0]!)));
  on("GET", "/v0/inboxes/:id/suppressions", (c) => ({ suppressions: svc.store.suppressions(svc.ownInbox(c.account(), c.params[0]!).id) }));
  on("POST", "/v0/domains", async (c) => {
    const { domain, records } = await svc.addDomain(c.account(), (await c.body()).domain);
    c.status = 201;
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
  on("DELETE", "/v0/domains/:domain", async (c) => {
    await svc.deleteDomain(c.account(), decodeURIComponent(c.params[0]!).toLowerCase());
    return { deleted: true };
  });

  // Inbox (provider contract v0) --------------------------------------------------
  on("GET", "/v0/me", (c) => {
    const i = c.inbox();
    const a = svc.store.account(i.account_id)!;
    return {
      ...inboxView(i),
      owner_email: a.owner_email,
      owner_confirmed: !svc.awaitingOwner(a),
      // The name this service writes in Authentication-Results. Agents trust only that header.
      authserv_id: cfg.mailHost.toLowerCase(),
      ...(svc.awaitingOwner(a) ? { send_only_to: [a.owner_email], claim_expired: svc.claimExpired(a) } : {}),
      usage: svc.usage(i),
    };
  });
  on("POST", "/v0/messages", async (c) => {
    const i = c.inbox();
    const b = await c.body();
    if (typeof b.raw !== "string") throw new ApiError(400, "invalid_raw", "raw must be the whole RFC 5322 message, base64-encoded");
    const out = await svc.send(i, Buffer.from(b.raw, "base64"), { from: b.from, to: b.to });
    if (out.held) {
      c.status = 202;
      return {
        accepted: [],
        rejected: out.rejected,
        held: out.held,
        id: out.id,
        ...(Object.keys(out.reasons).length ? { reasons: out.reasons } : {}),
        note: "Not sent yet: this inbox's owner approves each message first, in the web inbox. It goes out when they say yes.",
      };
    }
    return {
      accepted: out.accepted,
      rejected: out.rejected,
      id: out.id,
      ...(Object.keys(out.reasons).length ? { reasons: out.reasons } : {}),
      ...(out.messageIds ? { message_ids: out.messageIds } : {}),
      usage: svc.usage(svc.store.inbox(i.id)!),
    };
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
    // Downloaded as a file, never shown as a web page (a message could hold HTML or scripts).
    return new Raw(200, "message/rfc822", Buffer.from(raw), { "content-disposition": "attachment" });
  });
  on("DELETE", "/v0/messages/:id", (c) => {
    if (!svc.store.deleteMessage(c.inbox().id, decodeURIComponent(c.params[0]!))) throw new ApiError(404, "not_found", "No such message");
    return new Raw(204, "text/plain", "");
  });
  on("POST", "/v0/messages/:id/seen", (c) => {
    if (!svc.store.markSeen(c.inbox().id, decodeURIComponent(c.params[0]!))) throw new ApiError(404, "not_found", "No such message");
    return new Raw(204, "text/plain", "");
  });

  // Webhooks: a POST to the agent's own HTTPS address when mail arrives --------
  // The account owner manages them per inbox; an agent can manage its own with its inbox token.
  const putWebhook = async (c: Ctx, i: Inbox) => {
    const { url, secret } = await svc.setWebhook(i, (await c.body()).url);
    return {
      url,
      secret,
      events: ["message.received"],
      note: "Keep secret safe: it is shown only now. Check each call's webhook-signature header with it (Standard Webhooks, https://www.standardwebhooks.com). Calls carry who sent what, not the message itself: fetch that with the inbox token. POST .../webhook/test sends a test event.",
    };
  };
  on("GET", "/v0/inboxes/:id/webhook", (c) => svc.webhookView(svc.ownInbox(c.account(), c.params[0]!)));
  on("PUT", "/v0/inboxes/:id/webhook", (c) => putWebhook(c, svc.ownInbox(c.account(), c.params[0]!)));
  on("DELETE", "/v0/inboxes/:id/webhook", (c) => ({ deleted: svc.deleteWebhook(svc.ownInbox(c.account(), c.params[0]!)) }));
  on("POST", "/v0/inboxes/:id/webhook/test", (c) => {
    c.status = 202;
    return svc.testWebhook(svc.ownInbox(c.account(), c.params[0]!));
  });
  on("GET", "/v0/me/webhook", (c) => svc.webhookView(c.inbox()));
  on("PUT", "/v0/me/webhook", (c) => putWebhook(c, c.inbox()));
  on("DELETE", "/v0/me/webhook", (c) => ({ deleted: svc.deleteWebhook(c.inbox()) }));
  on("POST", "/v0/me/webhook/test", (c) => {
    c.status = 202;
    return svc.testWebhook(c.inbox());
  });

  // Public status page (also served at the root of MPS_STATUS_HOST) -----------
  on("GET", "/status", () => new Raw(200, "text/html; charset=utf-8", statusPage(svc.statusView()), STATUS_HEADERS));
  on("GET", "/status\\.json", () => new Raw(200, "application/json", JSON.stringify(svc.statusView()), { "cache-control": "max-age=30", "access-control-allow-origin": "*", "cross-origin-resource-policy": "cross-origin" }));
  on("GET", "/status\\.css", () => new Raw(200, "text/css; charset=utf-8", STATUS_CSS, { "cache-control": "max-age=3600" }));

  // Operator ------------------------------------------------------------------
  // Closed unless MPS_ADMIN_SECRET is set (the Worker deployment has no shell for `admin` commands).
  const admin = (c: Ctx) => {
    if (!cfg.adminSecret) throw new ApiError(404, "not_found", "Not found");
    const given = Buffer.from(/^Bearer\s+(\S+)$/i.exec(c.req.headers.get("authorization") ?? "")?.[1] ?? "");
    const want = Buffer.from(cfg.adminSecret);
    if (given.length !== want.length || !timingSafeEqual(given, want)) throw new ApiError(401, "unauthorized", "Wrong admin secret");
  };
  on("POST", "/v0/admin/invites", async (c) => {
    admin(c);
    const b = await c.body();
    const count = Math.max(1, Math.min(20, typeof b.count === "number" ? Math.floor(b.count) : 1));
    c.status = 201;
    // With email_to, the codes go only by email (so they never show up in a public log).
    if (b.email_to !== undefined) {
      await svc.mailInvites(b.email_to, count, b.note);
      return { count, note: "The codes were emailed. Each works once." };
    }
    const invites = Array.from({ length: count }, () => svc.createInvite(b.note));
    return { invites, note: "Each code works once. They are shown only now." };
  });
  on("POST", "/v0/admin/invites/revoke", (c) => {
    admin(c);
    return { revoked: svc.store.revokeUnusedInvites(svc.now()), note: "Every unused invite code stopped working." };
  });
  on("GET", "/v0/admin/invites", (c) => {
    admin(c);
    return { invites: svc.store.invites() };
  });
  on("POST", "/v0/admin/accounts/:id/suspend", (c) => {
    admin(c);
    svc.suspendAccount(decodeURIComponent(c.params[0]!));
    return { suspended: true };
  });
  on("GET", "/v0/admin/dns", (c) => {
    admin(c);
    return { domain: cfg.serviceDomain, records: recordsFor(cfg, svc.store.domain(cfg.serviceDomain)!) };
  });
  on("GET", "/v0/admin/waitlist", (c) => {
    admin(c);
    return { waitlist: svc.store.waitlist().map((w) => ({ email: w.email, joined_at: new Date(w.created_at).toISOString() })) };
  });
  on("DELETE", "/v0/admin/waitlist/:email", (c) => {
    admin(c);
    return { removed: svc.store.removeFromWaitlist(decodeURIComponent(c.params[0]!).trim().toLowerCase()) };
  });
  on("GET", "/v0/admin/usage", (c) => {
    admin(c);
    return svc.usageReport();
  });
  on("POST", "/v0/admin/usage/email", async (c) => {
    admin(c);
    if (!svc.cfg.operatorEmail) throw new ApiError(409, "no_operator_email", "Set MPS_OPERATOR_EMAIL first");
    return { sent: await svc.emailUsageReport() };
  });
  on("POST", "/v0/admin/checks", async (c) => {
    admin(c);
    return svc.runChecks();
  });
  on("GET", "/v0/admin/reports", (c) => {
    admin(c);
    return { reports: svc.store.reports() };
  });

  // Incoming mail over HTTP --------------------------------------------------
  // For deployments where another service is the MX (for example a Cloudflare
  // Email Worker that forwards each message here). Closed unless
  // MPS_INBOUND_SECRET is set. The body is the message exactly as received.
  on("POST", "/v0/inbound/raw", async (c) => {
    if (!cfg.inboundSecret) throw new ApiError(404, "not_found", "Not found");
    const given = Buffer.from(/^Bearer\s+(\S+)$/i.exec(c.req.headers.get("authorization") ?? "")?.[1] ?? "");
    const want = Buffer.from(cfg.inboundSecret);
    if (given.length !== want.length || !timingSafeEqual(given, want)) throw new ApiError(401, "unauthorized", "Wrong inbound secret");
    const header = (n: string) => (c.req.headers.get(n) ?? "").trim();
    const mailFrom = header("x-envelope-from").slice(0, 320);
    const rcpts = header("x-envelope-to")
      .split(",")
      .map((r) => r.trim())
      .filter(Boolean);
    if (!rcpts.length || rcpts.length > 50) throw new ApiError(400, "invalid_envelope", "X-Envelope-To must list 1 to 50 recipients");
    const remoteIp = header("x-remote-ip");
    const raw = await readBuffer(c.req, cfg.limits.maxMessageBytes, "Message too large");
    const r = await svc.receive(raw, { ip: isIpAddress(remoteIp) ? remoteIp : "", helo: header("x-remote-helo").slice(0, 255), mailFrom, rcpts });
    if (r.delivered.length) return { delivered: r.delivered, refused: r.refused };
    // Nothing delivered. "Try again later" refusals (daily limits) are temporary; the rest are permanent.
    const temporary = rcpts.some((x) => svc.checkRecipient(x, mailFrom)?.code === 452);
    throw new ApiError(temporary ? 429 : 422, temporary ? "try_later" : "rejected", Object.values(r.refused)[0] ?? "Not delivered", { refused: r.refused });
  });

  // Plumbing -----------------------------------------------------------------
  const web = registerWebRoutes(svc);
  return async (req, info) => {
    const url = new URL(req.url);
    if (cfg.webOrigin && url.origin === cfg.webOrigin) {
      svc.maintain();
      const w = await web(req, info.ip, readJson);
      if (w) {
        const headers = new Headers(SECURITY_HEADERS);
        for (const [k, v] of w.headers) headers.set(k, v);
        return new Response(w.body, { status: w.status, headers });
      }
      // Nothing else is served on the web inbox's address.
      return new Response(JSON.stringify({ error: { code: "not_found", message: "Not found" } }), { status: 404, headers: { ...SECURITY_HEADERS, "content-type": "application/json" } });
    }
    // The status page's own host serves only the status page.
    if (cfg.statusHost && url.hostname.toLowerCase() === cfg.statusHost) {
      if (url.pathname === "/" || url.pathname === "/index.html") url.pathname = "/status";
      else if (url.pathname === "/robots.txt") return new Response("User-agent: *\nAllow: /\n", { headers: { ...SECURITY_HEADERS, "content-type": "text/plain" } });
      else if (url.pathname !== "/status.json" && url.pathname !== "/status.css")
        return new Response("Not found", { status: 404, headers: { ...SECURITY_HEADERS, "content-type": "text/plain" } });
    }
    try {
      const route = routes.find((r) => r.method === req.method && r.pattern.test(url.pathname));
      if (!route) {
        const any = routes.some((r) => r.pattern.test(url.pathname));
        throw new ApiError(any ? 405 : 404, any ? "method_not_allowed" : "not_found", any ? "Method not allowed" : "Not found");
      }
      svc.maintain();
      const params = route.pattern.exec(url.pathname)!.slice(1);
      const bearer = /^Bearer\s+(\S+)$/i.exec(req.headers.get("authorization") ?? "")?.[1] ?? "";
      const ctx: Ctx = {
        req,
        status: 200,
        params,
        query: url.searchParams,
        ip: info.ip,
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
        const body = out.status === 204 ? null : typeof out.body === "string" ? out.body : new Uint8Array(out.body);
        return new Response(body, { status: out.status, headers: { ...SECURITY_HEADERS, "content-type": out.contentType, ...out.headers } });
      }
      return new Response(JSON.stringify(out), { status: ctx.status, headers: { ...SECURITY_HEADERS, "content-type": "application/json", "cache-control": "no-store" } });
    } catch (e) {
      const err = e instanceof ApiError ? e : new ApiError(500, "internal", "Something went wrong on our side");
      if (!(e instanceof ApiError)) console.error(e);
      if (url.pathname.startsWith("/claim/")) {
        const p = page("Sorry", `<p>${esc(err.message)}</p>`);
        return new Response(p.body as string, { status: err.status, headers: { ...SECURITY_HEADERS, ...p.headers } });
      }
      const extraHeaders = ((e as { headers?: Record<string, string> } | null)?.headers ?? {}) as Record<string, string>;
      return new Response(JSON.stringify({ error: { code: err.code, message: err.message, ...err.extra } }), {
        status: err.status,
        headers: { ...SECURITY_HEADERS, "content-type": "application/json", "cache-control": "no-store", ...extraHeaders },
      });
    }
  };
}

/**
 * Sent with every answer. The API serves JSON, so browsers are told to run
 * nothing, frame nothing and never guess content types; HTTPS is pinned for a
 * year. The claim pages override the content-security-policy with their own.
 */
export const SECURITY_HEADERS: Record<string, string> = {
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "strict-transport-security": "max-age=31536000",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
  "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=()",
};

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function page(title: string, body: string): Raw {
  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:36rem;margin:2rem auto;padding:0 1rem}button{font:inherit;padding:.5rem 1rem;margin:.5rem 0}form{margin:1rem 0}</style></head>
<body><h1>${esc(title)}</h1>${body}</body></html>`;
  return new Raw(200, "text/html; charset=utf-8", html, {
    "content-type": "text/html; charset=utf-8",
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
    "referrer-policy": "no-referrer",
    "cache-control": "no-store",
    "x-robots-tag": "noindex",
  });
}

/** Read a request body, refusing more than max bytes. */
async function readBuffer(req: Request, max: number, what = "Request body too large"): Promise<Buffer> {
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (declared > max) throw new ApiError(413, "too_large", what);
  if (!req.body) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = req.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > max) {
      await reader.cancel().catch(() => {});
      throw new ApiError(413, "too_large", what);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

async function readText(req: Request, max: number): Promise<string> {
  return (await readBuffer(req, max)).toString("utf8");
}

async function readJson(req: Request, max: number): Promise<Record<string, unknown>> {
  const buf = await readBuffer(req, max);
  if (!buf.length) return {};
  try {
    const j = JSON.parse(buf.toString("utf8")) as unknown;
    if (typeof j !== "object" || j === null || Array.isArray(j)) throw new Error();
    return j as Record<string, unknown>;
  } catch {
    throw new ApiError(400, "invalid_json", "The request body must be a JSON object");
  }
}

/** IPv4 or IPv6 address (no node:net, so it works in Workers too). */
export function isIpAddress(s: string): boolean {
  if (/^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/.test(s)) return true;
  return s.includes(":") && s.length <= 45 && /^[0-9a-fA-F:.]+$/.test(s) && (s.match(/::/g) ?? []).length <= 1;
}
