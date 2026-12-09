/**
 * Service settings. Everything has a safe local default, so `mailpact-service
 * start` works on a laptop with no setup and no mail ever leaves the machine.
 */
import { join } from "node:path";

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
}

export const DEFAULT_LIMITS: Limits = {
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
};

/** Where mail for addresses this service does not host goes. */
export type OutboundConfig =
  /** Write each message to <dataDir>/outbox as an .eml file. Nothing leaves the machine. (Default.) */
  | { type: "outbox" }
  /** Hand mail to an SMTP relay (your mail provider, or a sending service). */
  | { type: "relay"; host: string; port?: number; secure?: boolean; user?: string; password?: string }
  /** Refuse mail to outside addresses. */
  | { type: "none" };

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
}

export const RESERVED_LOCAL_PARTS = [
  "abuse", "admin", "administrator", "postmaster", "hostmaster", "webmaster", "root", "security", "support",
  "noreply", "no-reply", "mailer-daemon", "help", "info", "billing", "legal", "privacy", "staff", "system", "official",
];

function int(v: string | undefined, d: number): number {
  const n = v === undefined ? NaN : parseInt(v, 10);
  return Number.isFinite(n) ? n : d;
}

/** Settings from environment variables (see README). */
export function configFromEnv(env: NodeJS.ProcessEnv = process.env): ServiceConfig {
  const serviceDomain = (env.MPS_DOMAIN ?? "agents.localhost").toLowerCase();
  const httpPort = int(env.MPS_HTTP_PORT, 8025);
  let outbound: OutboundConfig = { type: "outbox" };
  if (env.MPS_OUTBOUND === "none") outbound = { type: "none" };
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
  };
}
