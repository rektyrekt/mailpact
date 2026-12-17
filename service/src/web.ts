/**
 * The web inbox: a small website where an agent's owner signs in (with a
 * one-time link we email them) and sees what their agents sent and received,
 * approves held mail, pauses an inbox and changes its settings.
 *
 * Served by the same Worker as the API, but only on the web inbox's own
 * address (MPS_WEB_ORIGIN, e.g. https://app.carrierbots.com), so its session
 * cookie never reaches the API's address. Off when MPS_WEB_ORIGIN is unset.
 *
 * Safety rules:
 * - The sign-in link carries its secret after "#", which browsers never send
 *   to a server, so it can't end up in logs, and mail scanners that open
 *   links can't use it up. The page posts it once to /web/login/finish.
 * - Session cookie: __Host- prefix, HttpOnly, Secure, SameSite=Strict, only
 *   its hash is stored, 7 days at most.
 * - Every change (POST/PUT) must come from the web inbox's own page (Origin
 *   check) and be JSON, so other sites can't make a signed-in browser act.
 * - Messages are shown as plain text by the page (never as HTML), and the
 *   page's Content-Security-Policy allows only its own script and style.
 */
import { createHash } from "node:crypto";
import { type MailpactKeysFile, discover, fetchKeys, inspectUnverifiedIntent, parseMessage, readIntent } from "mailpact";
import type { Account, Domain, Inbox, StoredMessage } from "./db.js";
import { recordsFor } from "./dns.js";
import { OWNER_PAUSE, type MailService } from "./service.js";
import { ApiError } from "./util.js";
import { WEB_ASSETS } from "./web-assets.js";

export const SESSION_COOKIE = "__Host-cb_session";

/** Only the page's own files: no inline script, no third-party anything. */
export const WEB_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

type Reply = { status: number; headers: Record<string, string>; body: string | Uint8Array | null };

interface WebCtx {
  req: Request;
  params: string[];
  query: URLSearchParams;
  ip: string;
  body: () => Promise<Record<string, unknown>>;
}

type WebRoute = { method: string; pattern: RegExp; handler: (c: WebCtx) => Promise<Reply | unknown> | Reply | unknown };

function html(body: string | Uint8Array, contentType: string, cache = "no-store"): Reply {
  return {
    status: 200,
    headers: {
      "content-type": contentType,
      "content-security-policy": WEB_CSP,
      "cache-control": cache,
      "x-robots-tag": "noindex",
      "referrer-policy": "no-referrer",
      "cross-origin-resource-policy": "same-origin",
    },
    body,
  };
}

function cookies(req: Request): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (req.headers.get("cookie") ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

/** Plain text of an HTML body, for messages that have no text part. Shown as text, never rendered. */
export function htmlToText(h: string): string {
  return h
    .replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, "\n")
    .replace(/<[^>]*>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** dkim/spf/dmarc results from the Authentication-Results header this service wrote (not any other). */
function authResults(headers: { name: string; value: string }[], authservId: string): Record<string, string> {
  // The first token (before any ";" or space) must be exactly our authserv-id.
  const ours = headers.find((h) => h.name.toLowerCase() === "authentication-results" && h.value.trim().split(/[;\s]/)[0]!.toLowerCase() === authservId.toLowerCase());
  const out: Record<string, string> = {};
  if (!ours) return out;
  for (const m of ours.value.matchAll(/\b(dkim|spf|dmarc)=([a-z]+)/gi)) if (!out[m[1]!.toLowerCase()]) out[m[1]!.toLowerCase()] = m[2]!.toLowerCase();
  return out;
}

/**
 * The "Mailpact verified" badge: the message's machine-readable request is
 * signed with a key its sender's domain publishes, matches From and this
 * inbox, AND our own DKIM check passed. Keys of domains hosted here are read
 * locally; others are found over DNS + HTTPS (no redirects, 5 s timeout) and
 * kept for an hour.
 */
type Verdict = { status: "verified" | "not_verified" | "none"; reason?: string };
const keyCache = new Map<string, { keys: MailpactKeysFile | null; until: number }>();

async function verifyIntent(svc: MailService, raw: Uint8Array, p: ReturnType<typeof parseMessage>, inbox: Inbox, dkim: string | undefined): Promise<Verdict> {
  if (!p.intentPart) return { status: "none" };
  if (!p.disclosure.signature) return { status: "not_verified", reason: "The request is not signed." };
  if (dkim !== "pass") return { status: "not_verified", reason: "The sender's domain signature (DKIM) did not check out." };
  const domain = p.from?.address.split("@")[1]?.toLowerCase();
  if (!domain) return { status: "not_verified", reason: "No sender address." };
  let keys: MailpactKeysFile | null = (svc.keys(domain) as MailpactKeysFile | undefined) ?? null;
  if (!keys) {
    const hit = keyCache.get(domain);
    if (hit && hit.until > svc.now()) keys = hit.keys;
    else {
      try {
        const within5s = <T>(p: Promise<T>) => Promise.race([p, new Promise<never>((_, no) => setTimeout(() => no(new Error("DNS lookup timed out")), 5000))]);
        const resolveTxt = async (name: string) => ((await within5s(svc.resolver(name, "TXT"))) as unknown[]).map((r) => (Array.isArray(r) ? (r as string[]) : [String(r)]));
        const d = await discover(domain, { resolveTxt, timeoutMs: 5000 });
        keys = d.policy?.keys ? await fetchKeys(d.policy.keys, { timeoutMs: 5000 }) : null;
      } catch {
        keys = null;
      }
      if (keyCache.size > 500) keyCache.clear();
      keyCache.set(domain, { keys, until: svc.now() + 3600_000 });
    }
  }
  if (!keys) return { status: "not_verified", reason: `${domain} does not publish Mailpact signing keys.` };
  const r = await readIntent(p, { keys, receivingAddress: inbox.address });
  return r.status === "verified" ? { status: "verified" } : { status: "not_verified", reason: r.reasons.join("; ") || r.status };
}

export function registerWebRoutes(svc: MailService): (req: Request, ip: string, readJson: (req: Request, max: number) => Promise<Record<string, unknown>>) => Promise<Response | undefined> {
  const cfg = svc.cfg;
  const routes: WebRoute[] = [];
  const on = (method: string, path: string, handler: WebRoute["handler"]) => routes.push({ method, pattern: new RegExp(`^${path.replace(/:[a-z]+/g, "([^/]+)")}$`), handler });

  const sessionOf = (c: WebCtx) => cookies(c.req)[SESSION_COOKIE] ?? "";
  const owner = (c: WebCtx): string => {
    const email = svc.webSessionEmail(sessionOf(c));
    if (!email) throw new ApiError(401, "signed_out", "Please sign in again.");
    return email;
  };
  const ownInbox = (c: WebCtx): { account: Account; inbox: Inbox } => {
    const email = owner(c);
    const account = svc.webAccountFor(email, decodeURIComponent(c.params[0]!));
    return { account, inbox: svc.ownInbox(account, decodeURIComponent(c.params[0]!)) };
  };
  const inboxCard = (a: Account, i: Inbox) => ({
    id: i.id,
    address: i.address,
    display_name: i.display_name,
    status: i.status,
    paused_by: i.status === "paused" ? (i.pause_reason === OWNER_PAUSE ? "you" : "us") : null,
    pause_reason: i.status === "paused" && i.pause_reason !== OWNER_PAUSE ? i.pause_reason : null,
    hold_outgoing: i.hold_outgoing,
    disclosure_line: i.disclosure_line,
    waiting: svc.store.heldCount(i.id),
    usage: svc.usage(i),
    stopped_recipients: svc.store.suppressions(i.id).length,
    account_confirmed: !svc.awaitingOwner(a),
  });
  const listItem = (m: StoredMessage) => ({
    id: m.id,
    from: m.from_addr,
    to: m.recipients,
    subject: m.subject,
    date: m.date && !Number.isNaN(Date.parse(m.date)) ? new Date(m.date).toISOString() : new Date(m.created_at).toISOString(),
    at: new Date(m.created_at).toISOString(),
    seen: m.seen,
    size: m.size,
    mailpact: m.conformance,
  });

  // The page and its files ----------------------------------------------------
  const page = () => html(WEB_ASSETS["index.html"]!, "text/html; charset=utf-8");
  on("GET", "/inbox", page);
  on("GET", "/inbox/", page);
  on("GET", "/inbox/login", page);
  on("GET", "/inbox/app\\.js", () => html(WEB_ASSETS["app.js"]!, "text/javascript; charset=utf-8", "no-cache"));
  on("GET", "/inbox/app\\.css", () => html(WEB_ASSETS["app.css"]!, "text/css; charset=utf-8", "no-cache"));
  on("GET", "/inbox/favicon\\.svg", () => html(WEB_ASSETS["favicon.svg"]!, "image/svg+xml", "public, max-age=86400"));
  on("GET", "/inbox/figtree\\.woff2", () => html(Buffer.from(WEB_ASSETS["figtree.woff2.b64"]!, "base64"), "font/woff2", "public, max-age=31536000, immutable"));

  // Signing in ---------------------------------------------------------------
  on("POST", "/web/login", async (c) => {
    await svc.requestWebLogin(await c.body(), c.ip);
    return { sent: true, note: "If that address has an account, a sign-in link is on its way. It works once, for 15 minutes." };
  });
  on("POST", "/web/login/finish", async (c) => {
    const r = svc.finishWebLogin((await c.body()).token);
    const maxAge = Math.floor((r.expires - svc.now()) / 1000);
    return {
      status: 200,
      headers: {
        "content-type": "application/json",
        "cache-control": "no-store",
        "set-cookie": `${SESSION_COOKIE}=${r.session}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Strict`,
      },
      body: JSON.stringify({ email: r.email }),
    } satisfies Reply;
  });
  on("POST", "/web/logout", (c) => {
    svc.endWebSession(sessionOf(c));
    return {
      status: 200,
      headers: { "content-type": "application/json", "cache-control": "no-store", "set-cookie": `${SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict` },
      body: JSON.stringify({ signed_out: true }),
    } satisfies Reply;
  });

  // What the owner sees ------------------------------------------------------
  on("GET", "/web/me", (c) => {
    const email = owner(c);
    const accounts = svc.store.accountsOfOwner(email);
    return {
      email,
      service: cfg.serviceName,
      domain: cfg.serviceDomain,
      inboxes: accounts.flatMap((a) => (svc.awaitingOwner(a) ? [] : svc.store.inboxesOf(a.id).map((i) => inboxCard(a, i)))),
      // Agents that signed themselves up and named this person, but are not confirmed yet.
      unconfirmed: accounts.filter((a) => svc.awaitingOwner(a)).flatMap((a) => svc.store.inboxesOf(a.id).map((i) => i.address)),
    };
  });
  on("GET", "/web/inboxes/:id/messages", (c) => {
    const { inbox } = ownInbox(c);
    const box = c.query.get("box") ?? "in";
    if (box !== "in" && box !== "out" && box !== "held") throw new ApiError(400, "invalid_box", "box must be in, out or held");
    const limit = Math.max(1, Math.min(100, parseInt(c.query.get("limit") ?? "50", 10) || 50));
    return { messages: svc.store.listMessages(inbox.id, box, limit, false).map(listItem) };
  });
  on("GET", "/web/inboxes/:id/messages/:mid", async (c) => {
    const { inbox } = ownInbox(c);
    const id = decodeURIComponent(c.params[1]!);
    const m = svc.store.message(inbox.id, id);
    const raw = svc.store.messageRaw(inbox.id, id);
    if (!m || !raw) throw new ApiError(404, "not_found", "No such message");
    const p = parseMessage(raw);
    const intent = inspectUnverifiedIntent(p) as { type?: unknown; summary?: unknown } | undefined;
    const text = p.text ?? (p.html ? htmlToText(p.html) : "");
    const checks = m.direction === "in" ? authResults(p.headers, cfg.mailHost) : {};
    const verdict = m.direction === "in" ? await verifyIntent(svc, raw, p, inbox, checks.dkim) : { status: "none" as const };
    return {
      ...listItem(m),
      direction: m.direction,
      from: p.from ? (p.from.name ? `${p.from.name} <${p.from.address}>` : p.from.address) : m.from_addr,
      cc: p.cc.map((a) => a.address),
      text: text.length > 200_000 ? `${text.slice(0, 200_000)}\n\n[... the rest is cut off here]` : text,
      attachments: p.attachments.map((a) => ({ filename: a.filename ?? null, type: a.contentType, size: a.bytes.length })),
      sent_by_ai_agent: p.disclosure.isAgent,
      agent_of: p.disclosure.agentOf.map((a) => a.address),
      intent: intent && typeof intent.type === "string" ? { type: intent.type, summary: typeof intent.summary === "string" ? intent.summary : null } : null,
      checks,
      mailpact_verified: verdict.status === "verified",
      ...(verdict.status === "not_verified" ? { not_verified_because: verdict.reason } : {}),
    };
  });

  // Their own domains ---------------------------------------------------------
  // Domains belong to an account; the web inbox uses the owner's first confirmed account.
  const mainAccount = (c: WebCtx): Account => {
    const a = svc.store.accountsOfOwner(owner(c)).find((x) => !svc.awaitingOwner(x));
    if (!a) throw new ApiError(404, "no_account", "You have no confirmed account yet.");
    return a;
  };
  const domainView = (d: Domain) => ({
    domain: d.name,
    status: d.status,
    records: recordsFor(cfg, d).map((r) => ({ purpose: r.purpose, type: r.type, host: r.host, value: r.value, priority: r.priority ?? null, required: r.required, note: r.note ?? null })),
    addresses: svc.store.inboxesOnDomain(d.name).map((i) => i.address),
  });
  on("GET", "/web/domains", (c) => {
    const email = owner(c);
    const domains = svc.store.accountsOfOwner(email).flatMap((a) => svc.store.domainsOf(a.id));
    return { enabled: svc.customDomainsFor({ owner_email: email }), service_domain: cfg.serviceDomain, domains: domains.map(domainView) };
  });
  on("POST", "/web/domains", async (c) => {
    const { domain } = await svc.addDomain(mainAccount(c), (await c.body()).domain);
    return domainView(domain);
  });
  const ownedDomain = (c: WebCtx): { account: Account; name: string } => {
    const name = decodeURIComponent(c.params[0]!).toLowerCase();
    const d = svc.store.domain(name);
    const account = d?.account_id ? svc.store.account(d.account_id) : undefined;
    if (!d || !account || account.owner_email !== owner(c) || account.status === "suspended") throw new ApiError(404, "not_found", "No such domain");
    return { account, name };
  };
  on("POST", "/web/domains/:domain/verify", async (c) => {
    const { account, name } = ownedDomain(c);
    const r = await svc.verifyDomain(account, name);
    return { ...domainView(r.domain), verified: r.verified, checks: r.checks.map((x) => ({ name: x.name, type: x.type, ok: x.ok, required: x.required, ...(x.type === "PROVIDER" ? { detail: x.found?.[0] ?? "" } : {}) })) };
  });
  on("DELETE", "/web/domains/:domain", async (c) => {
    const { account, name } = ownedDomain(c);
    await svc.deleteDomain(account, name);
    return { deleted: true };
  });

  // What the owner can change -------------------------------------------------
  on("POST", "/web/inboxes/:id/messages/:mid/approve", async (c) => {
    const { account, inbox } = ownInbox(c);
    const out = await svc.approveHeld(account, inbox.id, decodeURIComponent(c.params[1]!));
    return { sent: true, accepted: out.accepted, rejected: out.rejected, reasons: out.reasons };
  });
  on("POST", "/web/inboxes/:id/messages/:mid/reject", (c) => {
    const { account, inbox } = ownInbox(c);
    svc.rejectHeld(account, inbox.id, decodeURIComponent(c.params[1]!));
    return { deleted: true };
  });
  on("POST", "/web/inboxes/:id/pause", (c) => {
    const { account, inbox } = ownInbox(c);
    return inboxCard(account, svc.ownerPause(account, inbox.id));
  });
  on("POST", "/web/inboxes/:id/resume", (c) => {
    const { account, inbox } = ownInbox(c);
    return inboxCard(account, svc.ownerResume(account, inbox.id));
  });
  on("DELETE", "/web/inboxes/:id", (c) => {
    const { account, inbox } = ownInbox(c);
    // An inbox we paused stays until we've looked at it, so its mail can be checked.
    if (inbox.status === "paused" && inbox.pause_reason !== OWNER_PAUSE)
      throw new ApiError(403, "inbox_paused", `We paused this inbox. Write to abuse@${cfg.serviceDomain} and we'll delete it after we've looked.`);
    svc.deleteInbox(account, inbox.id);
    return { deleted: true };
  });
  on("PUT", "/web/inboxes/:id/settings", async (c) => {
    const { account, inbox } = ownInbox(c);
    return inboxCard(account, svc.setInboxOptions(account, inbox.id, await c.body()));
  });

  return async (req, ip, readJson) => {
    const url = new URL(req.url);
    if (!/^\/(inbox|web)(\/|$)/.test(url.pathname)) return undefined;
    // Only on the web inbox's own address, so its cookie never meets the API's.
    if (!cfg.webOrigin || url.origin !== cfg.webOrigin) return undefined;
    const route = routes.find((r) => r.method === req.method && r.pattern.test(url.pathname));
    const json = (status: number, body: unknown, extra: Record<string, string> = {}) =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...extra } });
    try {
      if (!route) throw new ApiError(404, "not_found", "Not found");
      if (req.method !== "GET") {
        // Changes only from our own page, as JSON (other sites can't send that without asking first).
        if (req.headers.get("origin") !== cfg.webOrigin) throw new ApiError(403, "wrong_origin", "Use the web inbox page to do that.");
        if (!(req.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) throw new ApiError(415, "json_only", "Send JSON.");
      }
      const ctx: WebCtx = { req, params: route.pattern.exec(url.pathname)!.slice(1), query: url.searchParams, ip, body: () => readJson(req, 4096) };
      const out = await route.handler(ctx);
      if (out && typeof out === "object" && "status" in out && "headers" in out && "body" in out) {
        const r = out as Reply;
        return new Response(typeof r.body === "string" || r.body === null ? r.body : new Uint8Array(r.body), { status: r.status, headers: r.headers });
      }
      return json(200, out);
    } catch (e) {
      const err = e instanceof ApiError ? e : new ApiError(500, "internal", "Something went wrong on our side");
      if (!(e instanceof ApiError)) console.error(e);
      return json(err.status, { error: { code: err.code, message: err.message } });
    }
  };
}

/** A short fingerprint of the web files, so tests can tell when web-assets.ts is out of date. */
export function webAssetsHash(): string {
  return createHash("sha256").update(JSON.stringify(WEB_ASSETS)).digest("hex").slice(0, 16);
}
