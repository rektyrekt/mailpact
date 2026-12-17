/**
 * The service as a Cloudflare Worker (the free deployment; see
 * deploy/free/README.md).
 *
 * - One Durable Object holds the whole service and its SQLite data, so the
 *   store works exactly as on Node, one request at a time.
 * - fetch(): the HTTP API, passed to that object.
 * - email(): Cloudflare Email Routing's catch-all for the service domain.
 * - Outgoing mail goes to an SMTP relay (Resend) over a TLS socket on port 465.
 * - DNS lookups go over HTTPS to Cloudflare's resolver.
 */
import "./worker-crypto.js";
import { DurableObject, type DurableObjectState } from "cloudflare:workers";
import { connect } from "cloudflare:sockets";
import { EmailMessage } from "cloudflare:email";
import { type ApiHandler, createHandler } from "./api.js";
import { configFromEnv } from "./config.js";
import { Store } from "./db.js";
import { dohResolver } from "./doh.js";
import { type CheckResult, type ComponentId, MailService } from "./service.js";
import { SocketSmtpTransport } from "./smtp-client.js";
import type { Row, SqlDb, SqlValue } from "./sql.js";
import type { OutboundTransport } from "./transport.js";
import { ipBucket } from "./util.js";
import { SesClient } from "./aws.js";
import { DomainRoutingTransport, handleSesNotification, SesDomainProvider, SesTransport } from "./ses.js";
import { forwardToOperator, handleEmail, type IncomingEmail } from "./worker-email.js";
import { gate, type RateLimit } from "./worker-gate.js";

interface SendEmail {
  send(message: EmailMessage): Promise<{ messageId?: string } | undefined>;
}

interface Env {
  /** Cloudflare Email Sending (send_email binding), for MPS_OUTBOUND=cloudflare. */
  EMAIL?: SendEmail;
  SERVICE: { idFromName(name: string): unknown; get(id: unknown): ServiceStub };
  /** Requests per minute from one network, for everything. */
  RATE_LIMIT?: RateLimit;
  /** A much lower limit for sign-ups, abuse reports and claim pages, which can make the service send mail. */
  SIGNUP_LIMIT?: RateLimit;
  [key: string]: unknown;
}

interface ServiceStub {
  fetch(req: Request): Promise<Response>;
  /** The cron's checks, run inside the object (RPC). */
  cron(external: Partial<Record<ComponentId, CheckResult>>): Promise<unknown>;
}

/** The Durable Object's SQLite, shaped like node:sqlite's DatabaseSync. */
export class DurableSql implements SqlDb {
  constructor(private readonly sql: DurableObjectState["storage"]["sql"]) {}
  exec(query: string): void {
    this.sql.exec(query);
  }
  prepare(query: string) {
    const bind = (p: SqlValue[]) => p.map((v) => (v instanceof Uint8Array ? v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength) : typeof v === "bigint" ? Number(v) : v));
    const rows = (p: SqlValue[]) => this.sql.exec(query, ...bind(p)).toArray().map(fromSql);
    return {
      get: (...p: SqlValue[]) => rows(p)[0],
      all: (...p: SqlValue[]) => rows(p),
      run: (...p: SqlValue[]) => {
        const c = this.sql.exec(query, ...bind(p));
        c.toArray();
        return { changes: c.rowsWritten };
      },
    };
  }
}

function fromSql(r: Record<string, unknown>): Row {
  const out: Row = {};
  for (const [k, v] of Object.entries(r)) out[k] = v instanceof ArrayBuffer ? new Uint8Array(v) : v;
  return out;
}

function stringVars(env: Env): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter((e): e is [string, string] => typeof e[1] === "string"));
}

const noOutside: OutboundTransport = {
  kind: "none",
  async deliver(_raw, _from, to) {
    return { accepted: [], rejected: to };
  },
};

/**
 * Outside mail through Cloudflare Email Sending. The message goes as is (our
 * DKIM signature stays valid), one recipient at a time. A recipient Cloudflare
 * won't send to (on the free plan: anyone who isn't a verified destination
 * address of the account) is reported as rejected, not as an error.
 */
export class CloudflareEmailTransport implements OutboundTransport {
  readonly kind = "cloudflare";
  // Seen live (17 Dec 2026): Gmail reported our mps1 signature as failing because
  // Cloudflare had put in its own Message-ID. Its docs list Date as replaced too.
  readonly replacesHeaders = ["Message-ID", "Date"] as const;
  constructor(private readonly binding: SendEmail) {}
  async deliver(raw: Uint8Array, from: string, to: string[]) {
    const text = new TextDecoder("latin1").decode(raw);
    const accepted: string[] = [];
    const rejected: string[] = [];
    // Cloudflare replaces the Message-ID (and Date), one per recipient. Keep the new ones,
    // so replies (which quote it in In-Reply-To) can be matched to what was sent.
    const messageIds: Record<string, string> = {};
    for (const r of to) {
      try {
        const res = await this.binding.send(new EmailMessage(from, r, text));
        if (res && typeof res.messageId === "string") messageIds[r.toLowerCase()] = res.messageId;
        accepted.push(r);
      } catch (e) {
        console.log(`Cloudflare Email Sending refused ${r}: ${(e as { code?: string }).code ?? ""} ${(e as Error).message}`);
        rejected.push(r);
      }
    }
    return { accepted, rejected, messageIds };
  }
}

export class MailServiceObject extends DurableObject<Env> {
  private readonly handle: ApiHandler;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const cfg = { ...configFromEnv(stringVars(env)), resolver: dohResolver(fetch) };
    const out = cfg.outbound;
    const base: OutboundTransport =
      out.type === "relay"
        ? new SocketSmtpTransport({
            host: out.host,
            port: out.port ?? 465,
            ...(out.user !== undefined ? { user: out.user } : {}),
            ...(out.password !== undefined ? { password: out.password } : {}),
            ehloName: cfg.mailHost,
            connect: (hostname, port) => connect({ hostname, port }, { secureTransport: out.secure ? "on" : "off" }),
          })
        : out.type === "cloudflare" && env.EMAIL
          ? new CloudflareEmailTransport(env.EMAIL)
          : noOutside;
    // Custom domains: their mail goes through Amazon SES (Cloudflare only serves our own domain).
    const ses = cfg.ses ? new SesClient(cfg.ses) : undefined;
    const transport = ses ? new DomainRoutingTransport(cfg.serviceDomain, base, new SesTransport(ses)) : base;
    const svc = new MailService(cfg, { store: new Store(new DurableSql(ctx.storage.sql)), transport, ...(ses ? { domainProvider: new SesDomainProvider(ses) } : {}) });
    // Webhook calls happen in the object's alarm, never while answering a request.
    svc.onWebhookDue = (at) => {
      ctx.waitUntil(
        (async () => {
          const cur = await ctx.storage.getAlarm();
          if (cur === null || cur > at) await ctx.storage.setAlarm(at);
        })(),
      );
    };
    this.svc = svc;
    this.handle = createHandler(svc);
  }
  private readonly svc: MailService;

  async fetch(req: Request): Promise<Response> {
    return this.handle(req, { ip: req.headers.get("cf-connecting-ip") ?? "unknown" });
  }

  /** Every few minutes, from the Worker's cron: status checks, alerts, the daily usage email. */
  async cron(external: Partial<Record<ComponentId, CheckResult>>): Promise<{ status: string }> {
    const v = await this.svc.runChecks(external);
    // A missed alarm (for example after a deploy) is picked up here.
    const next = this.svc.store.nextDeliveryAt();
    if (next !== undefined && (await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Math.max(next, Date.now()));
    return { status: v.status };
  }

  /** Deliver due webhook events, then sleep until the next one is due. */
  async alarm(): Promise<void> {
    const next = await this.svc.deliverWebhooks();
    if (next !== undefined) await this.ctx.storage.setAlarm(Math.max(next, Date.now() + 1000));
  }
}

/** Is the public website up? (The status page's "Website" line.) */
async function checkSite(url: string | undefined): Promise<CheckResult | undefined> {
  if (!url) return undefined;
  try {
    const res = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(10_000), headers: { "user-agent": "CarrierBots-Status/1" } });
    await res.body?.cancel().catch(() => {});
    return res.status >= 200 && res.status < 400 ? { state: "ok" } : { state: "down", detail: `The website answered with an error (${res.status}).` };
  } catch {
    return { state: "down", detail: "The website did not answer." };
  }
}

/**
 * The Durable Object didn't answer the cron: the API is down for everyone.
 * Tell the operator directly through the Email Sending binding, at most once
 * an hour (on the run in the first five minutes of the hour), since there is
 * nowhere to remember that we already did.
 */
async function alertDirectly(env: Env, vars: Record<string, string>, err: unknown, at: number): Promise<void> {
  const to = vars.MPS_OPERATOR_EMAIL;
  const domain = vars.MPS_DOMAIN;
  if (!env.EMAIL || !to || !domain || new Date(at).getUTCMinutes() >= 5) return;
  const name = vars.MPS_NAME ?? "Mail service";
  const raw = [
    `From: ${name} <noreply@${domain}>`,
    `To: <${to}>`,
    `Subject: ${name}: the API is down`,
    `Date: ${new Date(at).toUTCString().replace("GMT", "+0000")}`,
    `Message-ID: <alert-${at}@${domain}>`,
    "Auto-Submitted: auto-generated",
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "",
    `The automatic check could not reach the service's database (Durable Object).`,
    `Error: ${String((err as Error)?.message ?? err).slice(0, 300)}`,
    "",
    "You'll get this at most once an hour while it lasts.",
  ].join("\r\n");
  try {
    await env.EMAIL.send(new EmailMessage(`noreply@${domain}`, to, raw));
  } catch (e) {
    console.error(`Could not send the downtime alert: ${(e as Error).message}`);
  }
}

/** Amazon SES announcing received mail for a custom domain (through SNS). */
async function sesInbound(req: Request, env: Env): Promise<Response> {
  const vars = stringVars(env);
  const notFound = () => new Response("Not found", { status: 404 });
  if (!vars.MPS_SES_TOPIC_ARN || !vars.MPS_INBOUND_SECRET) return notFound();
  // Works as soon as the SES settings exist, even before custom domains are offered,
  // so the setup can confirm SNS's subscription and the real-mail test can run.
  const cfg = configFromEnv({ ...vars, MPS_CUSTOM_DOMAINS: "ses" });
  if (!cfg.ses) return notFound();
  // SNS messages are at most 256 KB.
  const len = Number(req.headers.get("content-length") ?? "0");
  if (len > 300_000) return new Response("Too large", { status: 413 });
  const body = await req.text();
  if (body.length > 300_000) return new Response("Too large", { status: 413 });
  const r = await handleSesNotification(body, new SesClient(cfg.ses), (q) => service(env).fetch(q), vars.MPS_INBOUND_SECRET, cfg.limits.maxMessageBytes);
  if (r.status >= 400) console.log(`SES notification: ${r.status} ${r.note}`);
  return new Response(r.note, { status: r.status });
}

function service(env: Env) {
  return env.SERVICE.get(env.SERVICE.idFromName("main"));
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (req.method === "POST" && url.pathname === "/v0/inbound/ses") return sesInbound(req, env);
    return (await gate(req, env)) ?? service(env).fetch(req);
  },
  async scheduled(controller: { scheduledTime: number }, env: Env): Promise<void> {
    const vars = stringVars(env);
    const website = await checkSite(vars.MPS_SITE_URL);
    try {
      await service(env).cron(website ? { website } : {});
    } catch (e) {
      console.error(`Status check failed: ${(e as Error).message}`);
      await alertDirectly(env, vars, e, controller.scheduledTime);
    }
  },
  async email(message: IncomingEmail, env: Env): Promise<void> {
    const vars = stringVars(env);
    if (!vars.MPS_INBOUND_SECRET) throw new Error("MPS_INBOUND_SECRET is not set");
    const max = Number(vars.MPS_LIMIT_MAX_MESSAGE_BYTES ?? "") || 10 * 1024 * 1024;
    // One sending server flooding us is asked to retry later (its mail is not lost).
    const allow = env.RATE_LIMIT ? async (ip: string) => (await env.RATE_LIMIT!.limit({ key: `mail:${ipBucket(ip || "unknown")}` })).success : undefined;
    const stored = await handleEmail(message, vars.MPS_INBOUND_SECRET, (req) => service(env).fetch(req), max, allow);
    // abuse@ and postmaster@ also go to the operator (a secret, never public).
    if (stored) await forwardToOperator(message, vars.MPS_OPERATOR_EMAIL, vars.MPS_DOMAIN);
  },
};
