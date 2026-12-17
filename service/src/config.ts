/**
 * Service settings. Everything has a safe local default, so `mailpact-service
 * start` works on a laptop with no setup and no mail ever leaves the machine.
 */
import { join } from "node:path";
import type { SesSettings } from "./aws.js";

export interface Limits {
  /** Messages one inbox may send per UTC day. */
  sendsPerInboxPerDay: number;
  /** Messages all inboxes of one account may send per UTC day. */
  sendsPerAccountPerDay: number;
  /** Per-inbox daily sends while the owner's email is not yet confirmed. */
  sendsPerInboxPerDayUnverified: number;
  /** Recipients (To + Cc) in one message. */
  maxRecipientsPerMessage: number;
  /** Largest message, sent or received, in bytes. */
  maxMessageBytes: number;
  inboxesPerAccount: number;
  /** New accounts from one IP address per UTC day. */
  signupsPerIpPerDay: number;
  /** Messages one inbox may receive per UTC day. */
  receivesPerInboxPerDay: number;
  /** Messages one outside sender may send to one inbox per UTC day (published in the Mailpact policy). */
  receivesPerSenderPerDay: number;
  /** Rejected recipients per inbox per day before the inbox is paused. */
  rejectsBeforePause: number;
  /** Abuse reports (from different reporters) per inbox before the inbox is paused. */
  reportsBeforePause: number;
  /** Agent self-signups that may name the same owner email per UTC day. */
  agentSignupsPerOwnerPerDay: number;
  /** Sends per day for a self-signed-up agent whose owner has not confirmed yet (only to the owner). */
  agentPendingSendsPerDay: number;
  /** Hours the owner has to confirm a self-signed-up agent before its inbox stops working. */
  agentClaimHours: number;
  /** Proof-of-work difficulty for agent self-signup, in leading zero bits of SHA-256 (20 = about a million tries, about a second). */
  agentSignupPowBits: number;
  /**
   * Messages the whole service may hand to the outside relay per UTC day, for
   * all accounts together (0 = no cap). Set it under your sending provider's
   * daily allowance (Resend's free plan: 100 a day) so agents get a clear
   * "try tomorrow" instead of failed sends. Service mail such as confirmation
   * codes counts too but is never blocked.
   */
  outsideSendsPerDay: number;
  /**
   * Messages the whole service may hand to the outside relay in any 30 days in
   * a row (0 = no cap). This is the money cap: keep it under what your sending
   * provider includes for free each month (Cloudflare Workers Paid: 3,000).
   * Unlike outsideSendsPerDay, it also blocks service mail (confirmation codes),
   * so new sign-ups wait until there is room again.
   */
  outsideSendsPer30Days: number;
  /** Service mail (confirmation codes, claim links, invites) per UTC day, all together (0 = no cap). Stops sign-ups being used to mail-bomb strangers. */
  systemMailsPerDay: number;
  /** New person accounts naming the same owner email per UTC day. */
  signupsPerOwnerPerDay: number;
  /** Messages the whole service may receive per UTC day, all inboxes together (0 = no cap). */
  receivesPerDay: number;
  /** Total bytes of stored mail, all inboxes together (0 = no cap). New mail waits ("try later") once it is reached. */
  maxStoredBytes: number;
  /** Bytes of stored mail per inbox (0 = no cap). The inbox is "full" until old mail is deleted or expires. */
  maxStoredBytesPerInbox: number;
  /** Days mail is kept before it is deleted automatically (0 = keep forever). */
  retentionDays: number;
  /** New waitlist sign-ups per UTC day, all together (0 = waitlist closed). */
  waitlistPerDay: number;
  /** Waitlist attempts from one network (IPv4 address or IPv6 /64) per UTC day. */
  waitlistPerIpPerDay: number;
  /** Most people the waitlist holds at once (a storage cap). */
  waitlistMax: number;
  /** Web inbox sign-in links one email address may ask for per UTC day. */
  webLoginsPerEmailPerDay: number;
  /** Web inbox sign-in requests from one network per UTC day. */
  webLoginsPerIpPerDay: number;
  /** Web inbox sign-in emails for everyone together per UTC day (its own budget, so logins can't use up sign-up mail). */
  webLoginMailsPerDay: number;
  /** Days a web inbox session lasts. */
  webSessionDays: number;
  /** Webhook calls (first tries and retries) the whole service may make per UTC day (0 = no cap). Past it, calls wait for the next day. */
  webhookAttemptsPerDay: number;
  /** Webhook calls for one inbox per UTC day, so one inbox can't use up the service-wide cap. */
  webhookAttemptsPerInboxPerDay: number;
  /** Test events (POST .../webhook/test) per inbox per UTC day. */
  webhookTestsPerInboxPerDay: number;
  /** Events waiting to be delivered to one inbox's webhook. Past it, new events are dropped (the mail itself is kept). */
  webhookPendingPerInbox: number;
  /** Mail to the operator (downtime alerts, the daily usage report) per UTC day. */
  operatorMailsPerDay: number;
}

export const DEFAULT_LIMITS: Limits = {
  waitlistPerDay: 500,
  waitlistPerIpPerDay: 20,
  waitlistMax: 50_000,
  webLoginsPerEmailPerDay: 5,
  webLoginsPerIpPerDay: 20,
  webLoginMailsPerDay: 20,
  webSessionDays: 7,
  webhookAttemptsPerDay: 0,
  webhookAttemptsPerInboxPerDay: 500,
  webhookTestsPerInboxPerDay: 10,
  webhookPendingPerInbox: 200,
  operatorMailsPerDay: 12,
  sendsPerInboxPerDay: 100,
  sendsPerAccountPerDay: 300,
  sendsPerInboxPerDayUnverified: 10,
  maxRecipientsPerMessage: 10,
  maxMessageBytes: 10 * 1024 * 1024,
  inboxesPerAccount: 10,
  signupsPerIpPerDay: 5,
  receivesPerInboxPerDay: 1000,
  receivesPerSenderPerDay: 50,
  rejectsBeforePause: 20,
  reportsBeforePause: 3,
  agentSignupsPerOwnerPerDay: 3,
  agentPendingSendsPerDay: 5,
  agentClaimHours: 72,
  agentSignupPowBits: 20,
  outsideSendsPerDay: 0,
  outsideSendsPer30Days: 0,
  systemMailsPerDay: 0,
  signupsPerOwnerPerDay: 3,
  receivesPerDay: 0,
  maxStoredBytes: 0,
  maxStoredBytesPerInbox: 0,
  retentionDays: 0,
};

/** Where mail for addresses this service does not host goes. */
export type OutboundConfig =
  /** Write each message to <dataDir>/outbox as an .eml file. Nothing leaves the machine. (Default.) */
  | { type: "outbox" }
  /** Hand mail to an SMTP relay (your mail provider, or a sending service). */
  | { type: "relay"; host: string; port?: number; secure?: boolean; user?: string; password?: string }
  /** Refuse mail to outside addresses. */
  | { type: "none" }
  /**
   * Cloudflare Email Sending (only in the Worker build, through its send_email
   * binding). On Cloudflare's free plan it reaches only the "verified
   * destination addresses" of the account; other recipients are refused.
   */
  | { type: "cloudflare" };

export type DnsResolver = (name: string, rrtype: string) => Promise<string[][] | string[]>;

export interface ServiceConfig {
  /** Product name shown in API responses and verification mail. The brand is still to be decided. */
  serviceName: string;
  /** The service's own mail domain: anyone can pick <name>@<serviceDomain>. */
  serviceDomain: string;
  /** Public base URL of the HTTP API (HTTPS in production). Used in policy and keys URLs. */
  publicBaseUrl: string;
  /** Host name of this service's mail server (MX target, Authentication-Results authserv-id). */
  mailHost: string;
  /** DKIM selector for the domains this service signs for. */
  dkimSelector: string;
  dataDir: string;
  httpPort: number;
  /** Inbound SMTP port: 25 in production, 2525 locally (ports below 1024 need admin rights). */
  smtpPort: number;
  /** Address to listen on; 127.0.0.1 keeps a local prototype private. */
  listenHost: string;
  outbound: OutboundConfig;
  limits: Limits;
  /** Local parts nobody may claim on the service domain. */
  reservedLocalParts: string[];
  /** DNS lookups (for tests). Default: the system resolver. */
  resolver?: DnsResolver;
  /** Clock (for tests). */
  now?: () => number;
  /** Trust X-Forwarded-For for the client IP (only behind your own reverse proxy). */
  trustProxy: boolean;
  /**
   * Shared secret for POST /v0/inbound/raw, the HTTP doorway for incoming mail
   * when another service (such as a Cloudflare Email Worker) is the MX instead
   * of our own SMTP server. Unset: the doorway is closed.
   */
  inboundSecret?: string;
  /** Let accounts add their own domains. Off for deployments that can't receive mail for other domains. */
  allowCustomDomains: boolean;
  /**
   * Amazon SES for custom domains (MPS_CUSTOM_DOMAINS=ses): their mail is
   * received by SES (MX inbound-smtp.<region>.amazonaws.com) and sent through
   * SES. Used where the service's own mail host can't serve other people's
   * domains, such as Cloudflare. Unset: custom domains use mailHost directly.
   */
  ses?: SesSettings;
  /**
   * MPS_CUSTOM_DOMAINS_TESTING=operator: only the operator's own account
   * (owner email = operatorEmail) may add domains, so the feature can be
   * tested with real mail before it is offered to anyone.
   */
  customDomainsOperatorOnly?: boolean;
  /**
   * Who may sign up. "invite" (default): every new account, and every agent
   * self-signup, needs an unused invite code from the operator. "open": anyone.
   */
  signups: "invite" | "open";
  /** Secret for the operator's HTTP admin routes (/v0/admin/...). Unset: those routes are closed. */
  adminSecret?: string;
  /**
   * Web pages (exact origins, like https://carrierbots.com) allowed to call
   * POST /v0/waitlist from a browser. Empty: no browser page may call it.
   */
  siteOrigins?: string[];
  /**
   * The service domain's DKIM private key (PEM), used only on the very first
   * start, when there is no key in the database yet. Unset: the service makes
   * one. The free Cloudflare deployment sets it, because making an RSA key
   * takes more computing time than the free plan allows in one request.
   */
  dkimPrivateKey?: string;
  /**
   * Where the web inbox lives (exact origin, like https://app.carrierbots.com).
   * Sign-in links point here, and only pages from this origin may change
   * anything. Unset: the web inbox is off.
   */
  webOrigin?: string;
  /** Where downtime alerts and the daily usage report go (the operator's own email). Unset: none are sent. */
  operatorEmail?: string;
  /** Email the operator a usage report once a day (at 12:00 UTC), when operatorEmail is set. */
  dailyUsageEmail: boolean;
  /** Host name of the public status page (e.g. status.carrierbots.com). The page is also at /status on the API. */
  statusHost?: string;
  /** Public website the status page checks (e.g. https://carrierbots.com/). */
  siteUrl?: string;
}

export const RESERVED_LOCAL_PARTS = [
  "abuse", "admin", "administrator", "postmaster", "hostmaster", "webmaster", "root", "security", "support",
  "noreply", "no-reply", "mailer-daemon", "help", "info", "billing", "legal", "privacy", "staff", "system", "official",
];

function int(v: string | undefined, d: number): number {
  const n = v === undefined ? NaN : parseInt(v, 10);
  return Number.isFinite(n) ? n : d;
}

/** An exact web origin (https, or http on localhost), or undefined. */
function webOrigin(v: string | undefined): string | undefined {
  if (!v) return undefined;
  const o = v.trim().replace(/\/+$/, "");
  if (/^https:\/\/[a-z0-9.-]+$/.test(o) || /^http:\/\/localhost(:\d+)?$/.test(o)) return o;
  throw new Error("MPS_WEB_ORIGIN must be an https origin like https://app.example.com (or http://localhost:port)");
}

function sesFromEnv(env: NodeJS.ProcessEnv): SesSettings {
  const need = ["MPS_SES_REGION", "MPS_SES_ACCESS_KEY_ID", "MPS_SES_SECRET_ACCESS_KEY", "MPS_SES_BUCKET", "MPS_SES_TOPIC_ARN"];
  const missing = need.filter((n) => !env[n]);
  if (missing.length) throw new Error(`MPS_CUSTOM_DOMAINS=ses needs ${missing.join(", ")}`);
  const region = env.MPS_SES_REGION!;
  if (!/^[a-z]{2}(-[a-z]+)+-\d$/.test(region)) throw new Error("MPS_SES_REGION must be an AWS region such as us-east-1");
  if (!/^arn:aws:sns:[a-z0-9-]+:\d{12}:[A-Za-z0-9_-]+$/.test(env.MPS_SES_TOPIC_ARN!)) throw new Error("MPS_SES_TOPIC_ARN must be an SNS topic ARN");
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(env.MPS_SES_BUCKET!)) throw new Error("MPS_SES_BUCKET must be an S3 bucket name");
  return {
    region,
    accessKeyId: env.MPS_SES_ACCESS_KEY_ID!,
    secretAccessKey: env.MPS_SES_SECRET_ACCESS_KEY!,
    bucket: env.MPS_SES_BUCKET!,
    prefix: env.MPS_SES_PREFIX ?? "inbound/",
    topicArn: env.MPS_SES_TOPIC_ARN!,
  };
}

/** Settings from environment variables (see README). */
export function configFromEnv(env: NodeJS.ProcessEnv = process.env): ServiceConfig {
  const serviceDomain = (env.MPS_DOMAIN ?? "agents.localhost").toLowerCase();
  const httpPort = int(env.MPS_HTTP_PORT, 8025);
  if (env.MPS_INBOUND_SECRET !== undefined && env.MPS_INBOUND_SECRET.length < 32) throw new Error("MPS_INBOUND_SECRET must be at least 32 characters");
  if (env.MPS_ADMIN_SECRET !== undefined && env.MPS_ADMIN_SECRET.length < 32) throw new Error("MPS_ADMIN_SECRET must be at least 32 characters");
  if (env.MPS_SIGNUPS !== undefined && env.MPS_SIGNUPS !== "invite" && env.MPS_SIGNUPS !== "open") throw new Error("MPS_SIGNUPS must be invite or open");
  let outbound: OutboundConfig = { type: "outbox" };
  if (env.MPS_OUTBOUND === "none") outbound = { type: "none" };
  if (env.MPS_OUTBOUND === "cloudflare") outbound = { type: "cloudflare" };
  if (env.MPS_OUTBOUND === "relay") {
    if (!env.MPS_RELAY_HOST) throw new Error("MPS_OUTBOUND=relay needs MPS_RELAY_HOST");
    outbound = {
      type: "relay",
      host: env.MPS_RELAY_HOST,
      port: int(env.MPS_RELAY_PORT, 587),
      secure: env.MPS_RELAY_SECURE === "true",
      ...(env.MPS_RELAY_USER ? { user: env.MPS_RELAY_USER } : {}),
      ...(env.MPS_RELAY_PASSWORD ? { password: env.MPS_RELAY_PASSWORD } : {}),
    };
  }
  let ses: SesSettings | undefined;
  if (env.MPS_CUSTOM_DOMAINS === "ses") {
    try {
      ses = sesFromEnv(env);
    } catch (e) {
      console.log(`Custom domains are off: ${(e as Error).message}`);
    }
  }
  const limits = { ...DEFAULT_LIMITS };
  for (const k of Object.keys(limits) as (keyof Limits)[]) {
    const envName = `MPS_LIMIT_${k.replace(/[A-Z]/g, (c) => `_${c}`).toUpperCase()}`;
    limits[k] = int(env[envName], limits[k]);
  }
  return {
    serviceName: env.MPS_NAME ?? "Agent Mail (prototype)",
    serviceDomain,
    publicBaseUrl: (env.MPS_PUBLIC_URL ?? `http://localhost:${httpPort}`).replace(/\/+$/, ""),
    mailHost: env.MPS_MAIL_HOST ?? `mx.${serviceDomain}`,
    dkimSelector: env.MPS_DKIM_SELECTOR ?? "mps1",
    dataDir: env.MPS_DATA_DIR ?? join(process.cwd(), ".mailpact-service"),
    httpPort,
    smtpPort: int(env.MPS_SMTP_PORT, 2525),
    listenHost: env.MPS_LISTEN ?? "127.0.0.1",
    outbound,
    limits,
    reservedLocalParts: RESERVED_LOCAL_PARTS,
    trustProxy: env.MPS_TRUST_PROXY === "true",
    ...(env.MPS_INBOUND_SECRET ? { inboundSecret: env.MPS_INBOUND_SECRET } : {}),
    // With MPS_CUSTOM_DOMAINS=ses but missing or bad SES settings, custom domains stay off (the rest of the service still runs).
    allowCustomDomains: env.MPS_CUSTOM_DOMAINS === "ses" ? !!ses : env.MPS_CUSTOM_DOMAINS !== "off",
    ...(ses ? { ses } : {}),
    ...(env.MPS_CUSTOM_DOMAINS_TESTING === "operator" ? { customDomainsOperatorOnly: true } : {}),
    signups: env.MPS_SIGNUPS === "open" ? "open" : "invite",
    ...(env.MPS_ADMIN_SECRET ? { adminSecret: env.MPS_ADMIN_SECRET } : {}),
    siteOrigins: (env.MPS_SITE_ORIGINS ?? "")
      .split(",")
      .map((o) => o.trim().replace(/\/+$/, ""))
      .filter((o) => /^https:\/\/[a-z0-9.-]+$/.test(o) || /^http:\/\/localhost(:\d+)?$/.test(o)),
    ...(webOrigin(env.MPS_WEB_ORIGIN) ? { webOrigin: webOrigin(env.MPS_WEB_ORIGIN)! } : {}),
    ...(env.MPS_OPERATOR_EMAIL && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(env.MPS_OPERATOR_EMAIL.trim()) ? { operatorEmail: env.MPS_OPERATOR_EMAIL.trim() } : {}),
    dailyUsageEmail: env.MPS_USAGE_EMAIL !== "off",
    ...(env.MPS_STATUS_HOST ? { statusHost: env.MPS_STATUS_HOST.toLowerCase() } : {}),
    ...(env.MPS_SITE_URL && /^https?:\/\//.test(env.MPS_SITE_URL) ? { siteUrl: env.MPS_SITE_URL } : {}),
    ...(env.MPS_DKIM_PRIVATE_KEY ? { dkimPrivateKey: env.MPS_DKIM_PRIVATE_KEY.replace(/\\n/g, "\n") } : {}),
  };
}
