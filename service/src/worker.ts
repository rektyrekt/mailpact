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
import { type ApiHandler, createHandler } from "./api.js";
import { configFromEnv } from "./config.js";
import { Store } from "./db.js";
import { dohResolver } from "./doh.js";
import { MailService } from "./service.js";
import { SocketSmtpTransport } from "./smtp-client.js";
import type { Row, SqlDb, SqlValue } from "./sql.js";
import type { OutboundTransport } from "./transport.js";
import { handleEmail, type IncomingEmail } from "./worker-email.js";

interface Env {
  SERVICE: { idFromName(name: string): unknown; get(id: unknown): { fetch(req: Request): Promise<Response> } };
  [key: string]: unknown;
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

export class MailServiceObject extends DurableObject<Env> {
  private readonly handle: ApiHandler;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const cfg = { ...configFromEnv(stringVars(env)), resolver: dohResolver(fetch) };
    const out = cfg.outbound;
    const transport: OutboundTransport =
      out.type === "relay"
        ? new SocketSmtpTransport({
            host: out.host,
            port: out.port ?? 465,
            ...(out.user !== undefined ? { user: out.user } : {}),
            ...(out.password !== undefined ? { password: out.password } : {}),
            ehloName: cfg.mailHost,
            connect: (hostname, port) => connect({ hostname, port }, { secureTransport: out.secure ? "on" : "off" }),
          })
        : noOutside;
    const svc = new MailService(cfg, { store: new Store(new DurableSql(ctx.storage.sql)), transport });
    this.handle = createHandler(svc);
  }

  async fetch(req: Request): Promise<Response> {
    return this.handle(req, { ip: req.headers.get("cf-connecting-ip") ?? "unknown" });
  }
}

function service(env: Env) {
  return env.SERVICE.get(env.SERVICE.idFromName("main"));
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    return service(env).fetch(req);
  },
  async email(message: IncomingEmail, env: Env): Promise<void> {
    const vars = stringVars(env);
    if (!vars.MPS_INBOUND_SECRET) throw new Error("MPS_INBOUND_SECRET is not set");
    const max = Number(vars.MPS_LIMIT_MAX_MESSAGE_BYTES ?? "") || 10 * 1024 * 1024;
    await handleEmail(message, vars.MPS_INBOUND_SECRET, (req) => service(env).fetch(req), max);
  },
};
