/**
 * Configuration: one JSON file, so the same server works with any inbox.
 * Secrets never need to sit in the file: any string value may instead be
 * {"env": "NAME"} (read from an environment variable) or {"file": "path"}
 * (read from a file, relative to the config file).
 */
import { readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import type { JWK } from "jose";
import { type Address, type Autonomy, AUTONOMY_VALUES, isAddrSpec, normalizeAllowList } from "mailpact";
import { DirectoryMailbox } from "./mailbox/directory.js";
import { HttpApiMailbox } from "./mailbox/http-api.js";
import { SmtpImapMailbox } from "./mailbox/smtp-imap.js";
import type { Mailbox } from "./mailbox/types.js";

export type Secret = string | { env: string } | { file: string };

export type MailboxConfig =
  | {
      type: "smtp-imap";
      smtp: { host: string; port?: number; secure?: boolean; user: Secret; password: Secret };
      imap: { host: string; port?: number; secure?: boolean; user: Secret; password: Secret; mailbox?: string };
      dkim?: { selector: string; privateKey: Secret; domain?: string };
    }
  | { type: "http-api"; baseUrl: string; token: Secret }
  | { type: "directory"; inbox: string; outbox: string };

export interface MailpactConfig {
  /** The agent's own address. Any local part on any domain you control. */
  address: string;
  /** Display name for From, e.g. "Scheduling Agent". */
  name?: string;
  /** The people the agent acts for (Agent-of). At least one. */
  principals: (string | Address)[];
  /** Default Mailpact-Autonomy for messages the agent sends on its own. */
  autonomy?: Autonomy;
  /** Private signing key (JWK with "kid") for intents. Without it, mail is sent without intents. */
  signingKey?: Secret;
  mailbox: MailboxConfig;
  receiving?: {
    /**
     * The authserv-id your own mail provider writes in Authentication-Results
     * (for example "mx.google.com"). Required to trust DKIM/DMARC results.
     */
    authservId?: string;
    /** Intent types this agent accepts. Default: schedule.*, info.*, task.*, mailpact.* */
    allow?: string[];
    lowStakesTypes?: string[];
    extensionTypes?: string[];
    /** Extra addresses that count as "this agent" (aliases). */
    aliases?: string[];
  };
  sending?: {
    /**
     * Which emails wait for a person's OK, besides the ones that touch money, contracts,
     * personal data, logins or deleting data (those always wait).
     * "off" (default): none. "new_recipients": the first email to anyone this agent has
     * never sent to. "all": every email, except to the agent's own people and `allow`.
     */
    hold?: "off" | "new_recipients" | "all";
    /** Addresses ("sam@firm.example") or whole domains ("firm.example") that never wait. At most 50. */
    allow?: string[];
  };
  limits?: {
    /** Most messages this agent may send in 24 hours, to everyone. Default 100. */
    perDay?: number;
    /** Most messages to one domain in 24 hours when the domain sets no limit. Default 20. */
    perDomainPerDay?: number;
    /** Most recipients on one message. Default 10. */
    maxRecipients?: number;
    /** Most bytes of attachments on one message, all files together. Default 5 MB. */
    maxAttachmentBytes?: number;
  };
  /**
   * How to check that the human body and the intent say the same thing.
   * "none" (default): a person decides. "sampling": ask the client's model.
   */
  consistency?: "none" | "sampling";
  /** Where the stop list, replay ids, approvals and send log live. Default: .mailpact-state next to the config. */
  stateDir?: string;
}

export interface LoadedConfig extends MailpactConfig {
  baseDir: string;
  stateDir: string;
  signingJwk?: JWK & { kid: string };
}

export function resolveSecret(v: Secret, baseDir: string, what: string): string {
  if (typeof v === "string") return v;
  if ("env" in v) {
    const x = process.env[v.env];
    if (x === undefined || x === "") throw new Error(`${what}: environment variable ${v.env} is not set`);
    return x;
  }
  if ("file" in v) return readFileSync(isAbsolute(v.file) ? v.file : resolve(baseDir, v.file), "utf8").trim();
  throw new Error(`${what}: expected a string, {"env": ...} or {"file": ...}`);
}

export function validateConfig(c: MailpactConfig): string[] {
  const errors: string[] = [];
  if (!isAddrSpec(c.address)) errors.push("address must be an email address such as agent@yourdomain.example");
  if (!Array.isArray(c.principals) || c.principals.length === 0) errors.push("principals must list at least one person the agent acts for");
  for (const p of c.principals ?? []) {
    const a = typeof p === "string" ? p : p?.address;
    if (!isAddrSpec(a)) errors.push(`principal ${JSON.stringify(p)} is not an email address`);
  }
  if (c.autonomy !== undefined && !AUTONOMY_VALUES.includes(c.autonomy)) errors.push(`autonomy must be one of ${AUTONOMY_VALUES.join(", ")}`);
  if (!c.mailbox || !["smtp-imap", "http-api", "directory"].includes(c.mailbox.type)) errors.push('mailbox.type must be "smtp-imap", "http-api" or "directory"');
  if (c.consistency !== undefined && !["none", "sampling"].includes(c.consistency)) errors.push('consistency must be "none" or "sampling"');
  if (c.sending?.hold !== undefined && !["off", "new_recipients", "all"].includes(c.sending.hold)) errors.push('sending.hold must be "off", "new_recipients" or "all"');
  if (c.sending?.allow !== undefined) {
    const r = Array.isArray(c.sending.allow) ? normalizeAllowList(c.sending.allow) : undefined;
    if (!r) errors.push("sending.allow must be a list of addresses or domains");
    else {
      if (r.invalid.length) errors.push(`sending.allow: not an address or domain: ${r.invalid.join(", ")}`);
      if (r.tooMany) errors.push("sending.allow can hold at most 50 entries");
    }
  }
  return errors;
}

export function loadConfig(path: string): LoadedConfig {
  const abs = resolve(path);
  const baseDir = dirname(abs);
  const raw = JSON.parse(readFileSync(abs, "utf8")) as MailpactConfig;
  return prepareConfig(raw, baseDir);
}

export function prepareConfig(raw: MailpactConfig, baseDir: string): LoadedConfig {
  const errors = validateConfig(raw);
  if (errors.length) throw new Error(`Invalid Mailpact config:\n- ${errors.join("\n- ")}`);
  const stateDir = raw.stateDir ? resolve(baseDir, raw.stateDir) : resolve(baseDir, ".mailpact-state");
  let signingJwk: (JWK & { kid: string }) | undefined;
  if (raw.signingKey !== undefined) {
    const jwk = JSON.parse(resolveSecret(raw.signingKey, baseDir, "signingKey")) as JWK;
    if (!jwk.d) throw new Error("signingKey must be a PRIVATE JWK (it has no \"d\")");
    if (!jwk.kid) throw new Error('signingKey must have a "kid" that matches your mailpact-keys.json');
    signingJwk = jwk as JWK & { kid: string };
  }
  return { ...raw, baseDir, stateDir, ...(signingJwk ? { signingJwk } : {}) };
}

export function createMailbox(c: LoadedConfig): Mailbox {
  const m = c.mailbox;
  const s = (v: Secret, what: string) => resolveSecret(v, c.baseDir, what);
  switch (m.type) {
    case "directory":
      return new DirectoryMailbox({ inbox: resolve(c.baseDir, m.inbox), outbox: resolve(c.baseDir, m.outbox) });
    case "http-api":
      return new HttpApiMailbox({ baseUrl: m.baseUrl, token: s(m.token, "mailbox.token") });
    case "smtp-imap":
      return new SmtpImapMailbox({
        smtp: { ...m.smtp, user: s(m.smtp.user, "smtp.user"), password: s(m.smtp.password, "smtp.password") },
        imap: { ...m.imap, user: s(m.imap.user, "imap.user"), password: s(m.imap.password, "imap.password") },
        ...(m.dkim
          ? { dkim: { domainName: m.dkim.domain ?? c.address.split("@")[1]!, keySelector: m.dkim.selector, privateKey: s(m.dkim.privateKey, "dkim.privateKey") } }
          : {}),
      });
  }
}
