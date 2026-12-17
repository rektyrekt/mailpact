import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { composeMessage, generateSigningKey, type Intent } from "mailpact";
import { type DnsResolver, DEFAULT_LIMITS, type Limits, RESERVED_LOCAL_PARTS, type ServiceConfig } from "../src/config.js";
import { startService, type Running } from "../src/app.js";
import { type DomainMailProvider, type MailService, solvePow } from "../src/service.js";
import { nodeService } from "../src/node.js";
import type { OutboundResult, OutboundTransport } from "../src/transport.js";

/** Captures outside mail instead of sending it. */
export class CaptureTransport implements OutboundTransport {
  readonly kind = "capture";
  /** Pretend the sending service replaces these headers (as Cloudflare does). */
  replacesHeaders?: string[];
  /** Pretend the sending service hands back new Message-IDs. */
  newIds = false;
  sent: { raw: string; from: string; to: string[] }[] = [];
  refuse = new Set<string>();
  async deliver(raw: Buffer, from: string, to: string[]): Promise<OutboundResult> {
    this.sent.push({ raw: raw.toString("latin1"), from, to });
    const accepted = to.filter((t) => !this.refuse.has(t));
    return {
      accepted,
      rejected: to.filter((t) => this.refuse.has(t)),
      ...(this.newIds ? { messageIds: Object.fromEntries(accepted.map((t, i) => [t.toLowerCase(), `<new${i}@provider.test>`])) } : {}),
    };
  }
  codeFor(to: string): string {
    const m = [...this.sent].reverse().find((s) => s.to.includes(to));
    return /confirmation code is: (\d{6})/.exec(m?.raw ?? "")?.[1] ?? "";
  }
}

/** A tiny fake DNS: tests add records; everything else does not exist. */
export class FakeDns {
  txt = new Map<string, string[]>();
  mx = new Map<string, string[]>();
  a = new Map<string, string[]>();
  lookups = 0;
  resolver: DnsResolver = async (name, rr) => {
    this.lookups++;
    const n = name.toLowerCase();
    if ((rr === "A" || rr === "AAAA") && this.a.has(n)) {
      const ips = this.a.get(n)!.filter((ip) => (rr === "A") === !ip.includes(":"));
      if (ips.length) return ips;
    }
    if (rr === "TXT" && this.txt.has(n)) return this.txt.get(n)!.map((v) => [v]);
    if (rr === "MX" && this.mx.has(n)) return this.mx.get(n)!.map((exchange) => ({ exchange, priority: 10 })) as never;
    throw Object.assign(new Error(`ENOTFOUND ${name}`), { code: "ENOTFOUND" });
  };
}

export interface Harness {
  run: Running;
  svc: MailService;
  base: string;
  transport: CaptureTransport;
  dns: FakeDns;
  now: { t: number };
  api(method: string, path: string, opts?: { key?: string; body?: unknown; ip?: string }): Promise<{ status: number; json: any; text: string }>;
  stop(): Promise<void>;
}

export async function harness(
  limits: Partial<Limits> = {},
  overrides: Partial<ServiceConfig> = {},
  extra: { transport?: (capture: CaptureTransport) => OutboundTransport; domainProvider?: DomainMailProvider } = {},
): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), "mps-"));
  const dns = new FakeDns();
  const now = { t: Date.parse("2026-12-09T12:00:00Z") };
  const cfg: ServiceConfig = {
    serviceName: "Test Agent Mail",
    serviceDomain: "agents.test",
    publicBaseUrl: "https://api.agents.test",
    mailHost: "mx.agents.test",
    dkimSelector: "mps1",
    dataDir: dir,
    httpPort: 0,
    smtpPort: 0,
    listenHost: "127.0.0.1",
    outbound: { type: "outbox" },
    // A tiny proof-of-work in tests (open sign-ups need one), unless a test sets it.
    limits: { ...DEFAULT_LIMITS, agentSignupPowBits: 4, ...limits },
    reservedLocalParts: RESERVED_LOCAL_PARTS,
    resolver: dns.resolver,
    now: () => now.t,
    trustProxy: true,
    allowCustomDomains: true,
    dailyUsageEmail: false,
    signups: "open",
    ...overrides,
  };
  const transport = new CaptureTransport();
  const svc = nodeService(cfg, { transport: extra.transport ? extra.transport(transport) : transport, ...(extra.domainProvider ? { domainProvider: extra.domainProvider } : {}) });
  const run = await startService(cfg, svc);
  const base = `http://127.0.0.1:${run.httpPort}`;
  return {
    run,
    svc,
    base,
    transport,
    dns,
    now,
    async api(method, path, opts = {}) {
      // Person sign-ups with open sign-ups need a solved proof-of-work: add one unless the test gave its own.
      if (method === "POST" && path === "/v0/accounts" && cfg.signups === "open" && opts.body && typeof opts.body === "object" && !("challenge" in opts.body)) {
        const ch = (await (await fetch(`${base}/v0/agent-signup/challenge`)).json()) as { challenge: string; difficulty: number };
        opts = { ...opts, body: { ...opts.body, challenge: ch.challenge, nonce: solvePow(ch.challenge, ch.difficulty) } };
      }
      const res = await fetch(`${base}${path}`, {
        method,
        headers: {
          ...(opts.key ? { authorization: `Bearer ${opts.key}` } : {}),
          ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
          "x-forwarded-for": opts.ip ?? "203.0.113.7",
        },
        ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
      });
      const text = await res.text();
      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {
        json = undefined;
      }
      return { status: res.status, json, text };
    },
    async stop() {
      await run.stop();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** Sign up, confirm the owner email, and return the account key. */
export async function account(h: Harness, owner: string, ip = "198.51.100.1"): Promise<string> {
  const r = await h.api("POST", "/v0/accounts", { body: { owner_email: owner, owner_name: "Test Owner" }, ip });
  if (r.status !== 201) throw new Error(r.text);
  const key = r.json.api_key as string;
  const v = await h.api("POST", "/v0/accounts/verify", { key, body: { code: h.transport.codeFor(owner) } });
  if (v.status !== 200) throw new Error(v.text);
  return key;
}

export async function inbox(h: Harness, key: string, local_part: string, extra: Record<string, unknown> = {}): Promise<{ id: string; address: string; token: string }> {
  const r = await h.api("POST", "/v0/inboxes", { key, body: { local_part, ...extra } });
  if (r.status !== 201) throw new Error(r.text);
  return r.json;
}

export async function agentMessage(opts: { from: string; to: string[]; owner: string; text?: string; subject?: string; intent?: Intent; signingKey?: Awaited<ReturnType<typeof generateSigningKey>>["signingKey"] }) {
  return composeMessage({
    from: opts.from,
    to: opts.to,
    subject: opts.subject ?? "Hello from an agent",
    agentOf: [opts.owner],
    autonomy: "autonomous",
    text: opts.text ?? "Hi! This is a test message.",
    ...(opts.intent ? { intent: opts.intent } : {}),
    ...(opts.signingKey ? { signingKey: opts.signingKey } : {}),
    date: new Date("2026-12-09T12:00:00Z"),
  });
}

export async function send(h: Harness, token: string, from: string, to: string[], raw: string) {
  return h.api("POST", "/v0/messages", { key: token, body: { from, to, raw: Buffer.from(raw, "binary").toString("base64") } });
}
