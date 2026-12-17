/**
 * Storage: one SQLite database (a file through Node's built-in node:sqlite, or
 * a Cloudflare Durable Object's storage; see sql.ts).
 * Secrets (API keys, inbox tokens, verification codes) are stored only as
 * SHA-256 hashes; the plain value is shown once, when it is created.
 */
import type { Row, SqlDb } from "./sql.js";

export type AccountStatus = "pending" | "active" | "suspended";
export type InboxStatus = "active" | "paused" | "deleted";
export type DomainStatus = "pending" | "verified";

export interface Account {
  id: string;
  owner_email: string;
  owner_name: string | null;
  status: AccountStatus;
  /** "person" = a person signed up; "agent" = an agent signed itself up and named this owner. */
  origin: "person" | "agent";
  created_at: number;
}

export interface Domain {
  name: string;
  /** null for the service's own domain. */
  account_id: string | null;
  status: DomainStatus;
  verify_token: string;
  dkim_selector: string;
  dkim_private_pem: string;
  dkim_public_b64: string;
  created_at: number;
  verified_at: number | null;
}

export interface Inbox {
  id: string;
  account_id: string;
  local_part: string;
  domain: string;
  address: string;
  display_name: string | null;
  status: InboxStatus;
  pause_reason: string | null;
  /** Intent type patterns this inbox accepts, published in the Mailpact policy. */
  accepts: string[];
  /** The owner asked to approve each outgoing message in the web inbox first. */
  hold_outgoing: boolean;
  /**
   * The owner wants the visible "Sent by an AI agent" line in the body.
   * The disclosure headers (Agent-of, Mailpact-*) are required either way.
   */
  disclosure_line: boolean;
  created_at: number;
}

export interface StoredMessage {
  id: string;
  inbox_id: string;
  /** in = received, out = sent, held = waiting for the owner's OK (not sent yet). */
  direction: "in" | "out" | "held";
  from_addr: string | null;
  subject: string | null;
  date: string | null;
  size: number;
  seen: boolean;
  created_at: number;
  message_id: string | null;
  conformance: string | null;
  recipients: string[];
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  owner_email TEXT NOT NULL,
  owner_name TEXT,
  api_key_hash TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL,
  verify_code_hash TEXT,
  signup_ip TEXT,
  origin TEXT NOT NULL DEFAULT 'person',
  claim_token_hash TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS invites (
  code_hash TEXT PRIMARY KEY,
  note TEXT,
  created_at INTEGER NOT NULL,
  used_by TEXT,
  used_at INTEGER
);
CREATE TABLE IF NOT EXISTS waitlist (
  email TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS owner_optouts (
  email TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS domains (
  name TEXT PRIMARY KEY,
  account_id TEXT,
  status TEXT NOT NULL,
  verify_token TEXT NOT NULL,
  dkim_selector TEXT NOT NULL,
  dkim_private_pem TEXT NOT NULL,
  dkim_public_b64 TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  verified_at INTEGER
);
CREATE TABLE IF NOT EXISTS inboxes (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  local_part TEXT NOT NULL,
  domain TEXT NOT NULL,
  address TEXT NOT NULL UNIQUE,
  display_name TEXT,
  token_hash TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL,
  pause_reason TEXT,
  accepts TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS signing_keys (
  kid TEXT PRIMARY KEY,
  inbox_id TEXT NOT NULL,
  domain TEXT NOT NULL,
  jwk TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  inbox_id TEXT NOT NULL,
  direction TEXT NOT NULL,
  from_addr TEXT,
  subject TEXT,
  date TEXT,
  size INTEGER NOT NULL,
  seen INTEGER NOT NULL DEFAULT 0,
  raw BLOB NOT NULL,
  created_at INTEGER NOT NULL,
  message_id TEXT,
  conformance TEXT,
  recipients TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS web_logins (
  token_hash TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS web_sessions (
  token_hash TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_inbox ON messages (inbox_id, direction, created_at);
CREATE TABLE IF NOT EXISTS usage (
  subject TEXT NOT NULL,
  day TEXT NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (subject, day)
);
CREATE TABLE IF NOT EXISTS suppressions (
  inbox_id TEXT NOT NULL,
  address TEXT NOT NULL,
  reason TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (inbox_id, address)
);
CREATE TABLE IF NOT EXISTS abuse_reports (
  id TEXT PRIMARY KEY,
  inbox_id TEXT,
  address TEXT NOT NULL,
  reporter TEXT NOT NULL,
  reason TEXT NOT NULL,
  message_id TEXT,
  reporter_ip TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS webhooks (
  inbox_id TEXT PRIMARY KEY,
  url TEXT NOT NULL,
  secret TEXT NOT NULL,
  status TEXT NOT NULL,
  disabled_reason TEXT,
  failures INTEGER NOT NULL DEFAULT 0,
  last_attempt_at INTEGER,
  last_result TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS webhook_deliveries (
  id TEXT PRIMARY KEY,
  inbox_id TEXT NOT NULL,
  payload TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS webhook_deliveries_due ON webhook_deliveries (next_at);
`;

export interface Webhook {
  inbox_id: string;
  url: string;
  secret: string;
  status: "active" | "disabled";
  disabled_reason: string | null;
  /** Failed attempts in a row. */
  failures: number;
  last_attempt_at: number | null;
  /** "ok 200", "http 500", "timeout", ... */
  last_result: string | null;
  created_at: number;
}

export interface WebhookDelivery {
  id: string;
  inbox_id: string;
  payload: string;
  attempts: number;
  next_at: number;
  created_at: number;
}

function toWebhook(r: Row | undefined): Webhook | undefined {
  if (!r) return undefined;
  return {
    inbox_id: r.inbox_id as string,
    url: r.url as string,
    secret: r.secret as string,
    status: r.status as "active" | "disabled",
    disabled_reason: (r.disabled_reason as string | null) ?? null,
    failures: Number(r.failures),
    last_attempt_at: r.last_attempt_at === null || r.last_attempt_at === undefined ? null : Number(r.last_attempt_at),
    last_result: (r.last_result as string | null) ?? null,
    created_at: Number(r.created_at),
  };
}


function toInbox(r: Row | undefined): Inbox | undefined {
  if (!r) return undefined;
  return {
    id: r.id as string,
    account_id: r.account_id as string,
    local_part: r.local_part as string,
    domain: r.domain as string,
    address: r.address as string,
    display_name: (r.display_name as string | null) ?? null,
    status: r.status as InboxStatus,
    pause_reason: (r.pause_reason as string | null) ?? null,
    accepts: JSON.parse(r.accepts as string) as string[],
    hold_outgoing: Number(r.hold_outgoing ?? 0) === 1,
    disclosure_line: Number(r.disclosure_line ?? 1) === 1,
    created_at: Number(r.created_at),
  };
}

function toAccount(r: Row | undefined): Account | undefined {
  if (!r) return undefined;
  return {
    id: r.id as string,
    owner_email: r.owner_email as string,
    owner_name: (r.owner_name as string | null) ?? null,
    status: r.status as AccountStatus,
    origin: (r.origin as "person" | "agent" | undefined) ?? "person",
    created_at: Number(r.created_at),
  };
}

function toDomain(r: Row | undefined): Domain | undefined {
  if (!r) return undefined;
  return {
    name: r.name as string,
    account_id: (r.account_id as string | null) ?? null,
    status: r.status as DomainStatus,
    verify_token: r.verify_token as string,
    dkim_selector: r.dkim_selector as string,
    dkim_private_pem: r.dkim_private_pem as string,
    dkim_public_b64: r.dkim_public_b64 as string,
    created_at: Number(r.created_at),
    verified_at: r.verified_at === null || r.verified_at === undefined ? null : Number(r.verified_at),
  };
}

function toMessage(r: Row): StoredMessage {
  return {
    id: r.id as string,
    inbox_id: r.inbox_id as string,
    direction: r.direction as "in" | "out" | "held",
    from_addr: (r.from_addr as string | null) ?? null,
    subject: (r.subject as string | null) ?? null,
    date: (r.date as string | null) ?? null,
    size: Number(r.size),
    seen: Number(r.seen) === 1,
    created_at: Number(r.created_at),
    message_id: (r.message_id as string | null) ?? null,
    conformance: (r.conformance as string | null) ?? null,
    recipients: JSON.parse(r.recipients as string) as string[],
  };
}

export class Store {
  constructor(readonly db: SqlDb) {
    this.db.exec(SCHEMA);
    // Databases made before agent self-signup existed.
    const cols = (this.db.prepare("PRAGMA table_info(accounts)").all() as Row[]).map((r) => r.name);
    if (!cols.includes("origin")) this.db.exec("ALTER TABLE accounts ADD COLUMN origin TEXT NOT NULL DEFAULT 'person'");
    if (!cols.includes("claim_token_hash")) this.db.exec("ALTER TABLE accounts ADD COLUMN claim_token_hash TEXT");
    // Databases made before the web inbox existed.
    const icols = (this.db.prepare("PRAGMA table_info(inboxes)").all() as Row[]).map((r) => r.name);
    if (!icols.includes("hold_outgoing")) this.db.exec("ALTER TABLE inboxes ADD COLUMN hold_outgoing INTEGER NOT NULL DEFAULT 0");
    if (!icols.includes("disclosure_line")) this.db.exec("ALTER TABLE inboxes ADD COLUMN disclosure_line INTEGER NOT NULL DEFAULT 1");
    this.db.exec("CREATE INDEX IF NOT EXISTS messages_age ON messages (created_at)");
    // Stored-bytes counters (for storage caps), counted once for databases made before they existed.
    if (!this.db.prepare("SELECT 1 AS ok FROM usage WHERE subject = 'stored' AND day = 'all'").get()) {
      this.db.prepare("INSERT INTO usage (subject, day, count) SELECT 'stored:' || inbox_id, 'all', SUM(size) FROM messages GROUP BY inbox_id").run();
      this.db.prepare("INSERT INTO usage (subject, day, count) SELECT 'stored', 'all', COALESCE(SUM(size), 0) FROM messages").run();
    }
  }
  // Invites ------------------------------------------------------------------
  insertInvite(codeHash: string, note: string | null, now: number): void {
    this.db.prepare("INSERT INTO invites (code_hash, note, created_at) VALUES (?,?,?)").run(codeHash, note, now);
  }
  inviteUnused(codeHash: string): boolean {
    return !!this.db.prepare("SELECT 1 AS ok FROM invites WHERE code_hash = ? AND used_by IS NULL").get(codeHash);
  }
  useInvite(codeHash: string, accountId: string, now: number): boolean {
    return Number(this.db.prepare("UPDATE invites SET used_by = ?, used_at = ? WHERE code_hash = ? AND used_by IS NULL").run(accountId, now, codeHash).changes) > 0;
  }
  /** Unused invite codes stop working (for codes that may have leaked). Returns how many. */
  revokeUnusedInvites(now: number): number {
    return Number(this.db.prepare("UPDATE invites SET used_by = 'revoked', used_at = ? WHERE used_by IS NULL").run(now).changes);
  }
  invites(): { note: string | null; created_at: number; used_by: string | null; used_at: number | null }[] {
    return (this.db.prepare("SELECT note, created_at, used_by, used_at FROM invites ORDER BY created_at").all() as Row[]).map((r) => ({
      note: (r.note as string | null) ?? null,
      created_at: Number(r.created_at),
      used_by: (r.used_by as string | null) ?? null,
      used_at: r.used_at === null || r.used_at === undefined ? null : Number(r.used_at),
    }));
  }

  close(): void {
    this.db.close?.();
  }

  // Accounts -----------------------------------------------------------------
  insertAccount(a: Account & { api_key_hash: string; verify_code_hash: string | null; signup_ip: string | null; claim_token_hash?: string | null }): void {
    this.db
      .prepare("INSERT INTO accounts (id, owner_email, owner_name, api_key_hash, status, verify_code_hash, signup_ip, origin, claim_token_hash, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)")
      .run(a.id, a.owner_email, a.owner_name, a.api_key_hash, a.status, a.verify_code_hash, a.signup_ip, a.origin, a.claim_token_hash ?? null, a.created_at);
  }
  accountByClaimHash(hash: string): Account | undefined {
    return toAccount(this.db.prepare("SELECT * FROM accounts WHERE claim_token_hash = ?").get(hash) as Row | undefined);
  }
  /** The owner confirmed: active, a new API key, and the claim link stops working. */
  claimAccount(id: string, apiKeyHash: string): void {
    this.db.prepare("UPDATE accounts SET status = 'active', api_key_hash = ?, claim_token_hash = NULL, verify_code_hash = NULL WHERE id = ?").run(apiKeyHash, id);
  }
  rejectAccount(id: string): void {
    this.db.prepare("UPDATE accounts SET status = 'suspended', claim_token_hash = NULL WHERE id = ?").run(id);
  }
  optOut(email: string, at: number): void {
    this.db.prepare("INSERT OR IGNORE INTO owner_optouts (email, created_at) VALUES (?,?)").run(email.toLowerCase(), at);
  }
  optedOut(email: string): boolean {
    return this.db.prepare("SELECT 1 FROM owner_optouts WHERE email = ?").get(email.toLowerCase()) !== undefined;
  }
  setting(key: string, make: () => string): string {
    const r = this.db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as Row | undefined;
    if (r) return r.value as string;
    const v = make();
    this.db.prepare("INSERT INTO settings (key, value) VALUES (?,?)").run(key, v);
    return v;
  }
  accountByKeyHash(hash: string): Account | undefined {
    return toAccount(this.db.prepare("SELECT * FROM accounts WHERE api_key_hash = ?").get(hash) as Row | undefined);
  }
  account(id: string): Account | undefined {
    return toAccount(this.db.prepare("SELECT * FROM accounts WHERE id = ?").get(id) as Row | undefined);
  }
  accountVerifyHash(id: string): string | null {
    const r = this.db.prepare("SELECT verify_code_hash FROM accounts WHERE id = ?").get(id) as Row | undefined;
    return (r?.verify_code_hash as string | null) ?? null;
  }
  setAccountStatus(id: string, status: AccountStatus): void {
    this.db.prepare("UPDATE accounts SET status = ?, verify_code_hash = CASE WHEN ? = 'active' THEN NULL ELSE verify_code_hash END WHERE id = ?").run(status, status, id);
  }

  // Domains ------------------------------------------------------------------
  insertDomain(d: Domain): void {
    this.db
      .prepare("INSERT INTO domains (name, account_id, status, verify_token, dkim_selector, dkim_private_pem, dkim_public_b64, created_at, verified_at) VALUES (?,?,?,?,?,?,?,?,?)")
      .run(d.name, d.account_id, d.status, d.verify_token, d.dkim_selector, d.dkim_private_pem, d.dkim_public_b64, d.created_at, d.verified_at);
  }
  domain(name: string): Domain | undefined {
    return toDomain(this.db.prepare("SELECT * FROM domains WHERE name = ?").get(name.toLowerCase()) as Row | undefined);
  }
  domainsOf(accountId: string): Domain[] {
    return (this.db.prepare("SELECT * FROM domains WHERE account_id = ? ORDER BY name").all(accountId) as Row[]).map((r) => toDomain(r)!);
  }
  markDomainVerified(name: string, at: number): void {
    this.db.prepare("UPDATE domains SET status = 'verified', verified_at = ? WHERE name = ?").run(at, name);
  }
  deleteDomain(name: string): void {
    this.db.prepare("DELETE FROM domains WHERE name = ?").run(name);
  }

  // Inboxes ------------------------------------------------------------------
  insertInbox(i: Inbox & { token_hash: string }): void {
    this.db
      .prepare("INSERT INTO inboxes (id, account_id, local_part, domain, address, display_name, token_hash, status, pause_reason, accepts, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
      .run(i.id, i.account_id, i.local_part, i.domain, i.address, i.display_name, i.token_hash, i.status, i.pause_reason, JSON.stringify(i.accepts), i.created_at);
  }
  inbox(id: string): Inbox | undefined {
    return toInbox(this.db.prepare("SELECT * FROM inboxes WHERE id = ?").get(id) as Row | undefined);
  }
  inboxByAddress(address: string): Inbox | undefined {
    return toInbox(this.db.prepare("SELECT * FROM inboxes WHERE address = ? AND status != 'deleted'").get(address.toLowerCase()) as Row | undefined);
  }
  /** Any inbox ever created at this address, deleted ones included (addresses are never reused). */
  addressTaken(address: string): boolean {
    return this.db.prepare("SELECT 1 FROM inboxes WHERE address = ?").get(address.toLowerCase()) !== undefined;
  }
  inboxByTokenHash(hash: string): Inbox | undefined {
    return toInbox(this.db.prepare("SELECT * FROM inboxes WHERE token_hash = ? AND status != 'deleted'").get(hash) as Row | undefined);
  }
  inboxesOf(accountId: string): Inbox[] {
    return (this.db.prepare("SELECT * FROM inboxes WHERE account_id = ? AND status != 'deleted' ORDER BY created_at").all(accountId) as Row[]).map((r) => toInbox(r)!);
  }
  inboxesOnDomain(domain: string): Inbox[] {
    return (this.db.prepare("SELECT * FROM inboxes WHERE domain = ? AND status = 'active' ORDER BY address").all(domain) as Row[]).map((r) => toInbox(r)!);
  }
  /** Active inboxes whose owner has confirmed (what the public policy lists). */
  listedInboxesOnDomain(domain: string): Inbox[] {
    return (
      this.db
        .prepare("SELECT i.* FROM inboxes i JOIN accounts a ON a.id = i.account_id WHERE i.domain = ? AND i.status = 'active' AND NOT (a.origin = 'agent' AND a.status != 'active') ORDER BY i.address")
        .all(domain) as Row[]
    ).map((r) => toInbox(r)!);
  }
  setInboxStatus(id: string, status: InboxStatus, reason: string | null): void {
    this.db.prepare("UPDATE inboxes SET status = ?, pause_reason = ? WHERE id = ?").run(status, reason, id);
  }
  setInboxToken(id: string, hash: string): void {
    this.db.prepare("UPDATE inboxes SET token_hash = ? WHERE id = ?").run(hash, id);
  }
  setInboxOptions(id: string, o: { hold_outgoing?: boolean; disclosure_line?: boolean }): void {
    if (o.hold_outgoing !== undefined) this.db.prepare("UPDATE inboxes SET hold_outgoing = ? WHERE id = ?").run(o.hold_outgoing ? 1 : 0, id);
    if (o.disclosure_line !== undefined) this.db.prepare("UPDATE inboxes SET disclosure_line = ? WHERE id = ?").run(o.disclosure_line ? 1 : 0, id);
  }
  setInboxAccepts(id: string, accepts: string[]): void {
    this.db.prepare("UPDATE inboxes SET accepts = ? WHERE id = ?").run(JSON.stringify(accepts), id);
  }

  // Signing keys (public only) ----------------------------------------------
  upsertSigningKey(kid: string, inboxId: string, domain: string, jwk: object, at: number): void {
    this.db.prepare("INSERT OR REPLACE INTO signing_keys (kid, inbox_id, domain, jwk, created_at) VALUES (?,?,?,?,?)").run(kid, inboxId, domain, JSON.stringify(jwk), at);
  }
  signingKey(kid: string): { inbox_id: string; domain: string } | undefined {
    return this.db.prepare("SELECT inbox_id, domain FROM signing_keys WHERE kid = ?").get(kid) as { inbox_id: string; domain: string } | undefined;
  }
  signingKeysOnDomain(domain: string): object[] {
    const rows = this.db
      .prepare(
        `SELECT k.jwk FROM signing_keys k JOIN inboxes i ON i.id = k.inbox_id JOIN accounts a ON a.id = i.account_id
         WHERE k.domain = ? AND i.status = 'active' AND NOT (a.origin = 'agent' AND a.status != 'active') ORDER BY k.kid`,
      )
      .all(domain) as Row[];
    return rows.map((r) => JSON.parse(r.jwk as string) as object);
  }
  deleteSigningKeys(inboxId: string): void {
    this.db.prepare("DELETE FROM signing_keys WHERE inbox_id = ?").run(inboxId);
  }

  // Messages -----------------------------------------------------------------
  insertMessage(m: StoredMessage, raw: Uint8Array): void {
    this.db
      .prepare("INSERT INTO messages (id, inbox_id, direction, from_addr, subject, date, size, seen, raw, created_at, message_id, conformance, recipients) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)")
      .run(m.id, m.inbox_id, m.direction, m.from_addr, m.subject, m.date, m.size, m.seen ? 1 : 0, raw, m.created_at, m.message_id, m.conformance, JSON.stringify(m.recipients));
    this.addUsage(`stored:${m.inbox_id}`, "all", m.size);
    this.addUsage("stored", "all", m.size);
  }
  /** Bytes of mail stored for one inbox, or (no argument) for the whole service. */
  storedBytes(inboxId?: string): number {
    return this.usage(inboxId ? `stored:${inboxId}` : "stored", "all");
  }
  /** Delete one message. */
  deleteMessage(inboxId: string, id: string): boolean {
    const r = this.db.prepare("SELECT size FROM messages WHERE inbox_id = ? AND id = ?").get(inboxId, id) as Row | undefined;
    if (!r) return false;
    this.db.prepare("DELETE FROM messages WHERE inbox_id = ? AND id = ?").run(inboxId, id);
    this.addUsage(`stored:${inboxId}`, "all", -Number(r.size));
    this.addUsage("stored", "all", -Number(r.size));
    return true;
  }
  /** Delete all mail of one inbox (when the inbox is deleted). */
  deleteMessagesOf(inboxId: string): void {
    const n = this.storedBytes(inboxId);
    this.db.prepare("DELETE FROM messages WHERE inbox_id = ?").run(inboxId);
    this.addUsage(`stored:${inboxId}`, "all", -n);
    this.addUsage("stored", "all", -n);
  }
  /** Delete mail older than a moment, and daily counters older than a day. */
  purgeOlderThan(before: number, beforeDay: string): void {
    const sizes = this.db.prepare("SELECT inbox_id, SUM(size) AS n FROM messages WHERE created_at < ? GROUP BY inbox_id").all(before) as Row[];
    this.db.prepare("DELETE FROM messages WHERE created_at < ?").run(before);
    for (const r of sizes) {
      this.addUsage(`stored:${r.inbox_id as string}`, "all", -Number(r.n));
      this.addUsage("stored", "all", -Number(r.n));
    }
    this.db.prepare("DELETE FROM usage WHERE day < ? AND day GLOB '[0-9][0-9][0-9][0-9]-*'").run(beforeDay);
  }
  listMessages(inboxId: string, direction: "in" | "out" | "held", limit: number, unseenOnly: boolean): StoredMessage[] {
    const sql = `SELECT id, inbox_id, direction, from_addr, subject, date, size, seen, created_at, message_id, conformance, recipients FROM messages
      WHERE inbox_id = ? AND direction = ? ${unseenOnly ? "AND seen = 0" : ""} ORDER BY created_at DESC, rowid DESC LIMIT ?`;
    return (this.db.prepare(sql).all(inboxId, direction, limit) as Row[]).map(toMessage);
  }
  /** One message's summary (any direction). */
  message(inboxId: string, id: string): StoredMessage | undefined {
    const r = this.db
      .prepare("SELECT id, inbox_id, direction, from_addr, subject, date, size, seen, created_at, message_id, conformance, recipients FROM messages WHERE inbox_id = ? AND id = ?")
      .get(inboxId, id) as Row | undefined;
    return r ? toMessage(r) : undefined;
  }
  /** Messages waiting for the owner's OK, per inbox. */
  heldCount(inboxId: string): number {
    return Number((this.db.prepare("SELECT COUNT(*) AS n FROM messages WHERE inbox_id = ? AND direction = 'held'").get(inboxId) as Row).n);
  }
  messageRaw(inboxId: string, id: string): Uint8Array | undefined {
    const r = this.db.prepare("SELECT raw FROM messages WHERE inbox_id = ? AND id = ?").get(inboxId, id) as Row | undefined;
    return r ? new Uint8Array(r.raw as Uint8Array) : undefined;
  }
  markSeen(inboxId: string, id: string): boolean {
    return Number(this.db.prepare("UPDATE messages SET seen = 1 WHERE inbox_id = ? AND id = ?").run(inboxId, id).changes) > 0;
  }
  /** The inbox that sent the message with this Message-ID (for abuse reports). */
  senderOfMessageId(messageId: string): string | undefined {
    const r = this.db.prepare("SELECT inbox_id FROM messages WHERE direction = 'out' AND message_id = ?").get(messageId) as Row | undefined;
    return r?.inbox_id as string | undefined;
  }

  // Web inbox sign-in (only hashes of the link and session secrets are kept) --
  insertWebLogin(tokenHash: string, email: string, at: number): void {
    this.db.prepare("INSERT INTO web_logins (token_hash, email, created_at) VALUES (?,?,?)").run(tokenHash, email, at);
  }
  webLogin(tokenHash: string): { email: string; created_at: number } | undefined {
    const r = this.db.prepare("SELECT email, created_at FROM web_logins WHERE token_hash = ?").get(tokenHash) as Row | undefined;
    return r ? { email: r.email as string, created_at: Number(r.created_at) } : undefined;
  }
  /** Use a sign-in link once. False if it was already used. */
  useWebLogin(tokenHash: string): boolean {
    return Number(this.db.prepare("DELETE FROM web_logins WHERE token_hash = ?").run(tokenHash).changes) > 0;
  }
  insertWebSession(tokenHash: string, email: string, at: number, expires: number): void {
    this.db.prepare("INSERT INTO web_sessions (token_hash, email, created_at, expires_at) VALUES (?,?,?,?)").run(tokenHash, email, at, expires);
  }
  webSession(tokenHash: string, now: number): string | undefined {
    const r = this.db.prepare("SELECT email FROM web_sessions WHERE token_hash = ? AND expires_at > ?").get(tokenHash, now) as Row | undefined;
    return r?.email as string | undefined;
  }
  deleteWebSession(tokenHash: string): void {
    this.db.prepare("DELETE FROM web_sessions WHERE token_hash = ?").run(tokenHash);
  }
  /** Sign out everywhere (for one email address). */
  deleteWebSessionsOf(email: string): void {
    this.db.prepare("DELETE FROM web_sessions WHERE email = ?").run(email);
  }
  purgeWebAuth(now: number, loginMaxAgeMs: number): void {
    this.db.prepare("DELETE FROM web_logins WHERE created_at < ?").run(now - loginMaxAgeMs);
    this.db.prepare("DELETE FROM web_sessions WHERE expires_at < ?").run(now);
  }
  /** Accounts an owner email may see in the web inbox: not suspended, not the service's own. */
  accountsOfOwner(email: string): Account[] {
    return (this.db.prepare("SELECT * FROM accounts WHERE owner_email = ? AND status != 'suspended' AND id != 'acct_system' ORDER BY created_at").all(email.toLowerCase()) as Row[]).map(
      (r) => toAccount(r)!,
    );
  }

  // Waitlist (only an email and a time; nothing else is kept) ----------------
  /** Adds the email; false if it was already there. */
  addToWaitlist(email: string, at: number): boolean {
    return Number(this.db.prepare("INSERT OR IGNORE INTO waitlist (email, created_at) VALUES (?,?)").run(email, at).changes) > 0;
  }
  waitlist(): { email: string; created_at: number }[] {
    return this.db.prepare("SELECT email, created_at FROM waitlist ORDER BY created_at").all() as { email: string; created_at: number }[];
  }
  waitlistSize(): number {
    return Number((this.db.prepare("SELECT COUNT(*) AS n FROM waitlist").get() as Row).n);
  }
  removeFromWaitlist(email: string): boolean {
    return Number(this.db.prepare("DELETE FROM waitlist WHERE email = ?").run(email).changes) > 0;
  }

  // Daily usage counters -----------------------------------------------------
  usage(subject: string, day: string): number {
    const r = this.db.prepare("SELECT count FROM usage WHERE subject = ? AND day = ?").get(subject, day) as Row | undefined;
    return r ? Number(r.count) : 0;
  }
  addUsage(subject: string, day: string, n = 1): number {
    this.db.prepare("INSERT INTO usage (subject, day, count) VALUES (?,?,?) ON CONFLICT (subject, day) DO UPDATE SET count = count + excluded.count").run(subject, day, n);
    return this.usage(subject, day);
  }
  /** Sum of a daily counter from a UTC day (inclusive) to now. */
  usageSince(subject: string, fromDay: string): number {
    const r = this.db.prepare("SELECT COALESCE(SUM(count), 0) AS n FROM usage WHERE subject = ? AND day >= ? AND day GLOB '[0-9][0-9][0-9][0-9]-*'").get(subject, fromDay) as Row;
    return Number(r.n);
  }

  // Suppressions (STOP) ------------------------------------------------------
  suppress(inboxId: string, address: string, reason: string, at: number): void {
    this.db.prepare("INSERT OR IGNORE INTO suppressions (inbox_id, address, reason, created_at) VALUES (?,?,?,?)").run(inboxId, address.toLowerCase(), reason, at);
  }
  isSuppressed(inboxId: string, address: string): boolean {
    return this.db.prepare("SELECT 1 FROM suppressions WHERE inbox_id = ? AND address = ?").get(inboxId, address.toLowerCase()) !== undefined;
  }
  suppressions(inboxId: string): { address: string; reason: string; created_at: number }[] {
    return this.db.prepare("SELECT address, reason, created_at FROM suppressions WHERE inbox_id = ? ORDER BY created_at").all(inboxId) as {
      address: string;
      reason: string;
      created_at: number;
    }[];
  }

  // Abuse reports --------------------------------------------------------------
  insertReport(r: { id: string; inbox_id: string | null; address: string; reporter: string; reason: string; message_id: string | null; reporter_ip: string | null; created_at: number }): void {
    this.db
      .prepare("INSERT INTO abuse_reports (id, inbox_id, address, reporter, reason, message_id, reporter_ip, created_at) VALUES (?,?,?,?,?,?,?,?)")
      .run(r.id, r.inbox_id, r.address, r.reporter, r.reason, r.message_id, r.reporter_ip, r.created_at);
  }
  /**
   * Different reporters of an inbox, counted by network (reporter_ip holds the
   * reporter's IP bucket), because the "reporter" email in a report is just
   * text anyone can make up.
   */
  distinctReporters(inboxId: string): number {
    const r = this.db.prepare("SELECT COUNT(DISTINCT COALESCE(reporter_ip, reporter)) AS n FROM abuse_reports WHERE inbox_id = ?").get(inboxId) as Row;
    return Number(r.n);
  }
  reports(): Row[] {
    return this.db.prepare("SELECT * FROM abuse_reports ORDER BY created_at DESC").all() as Row[];
  }

  // Webhooks -------------------------------------------------------------------
  /** Set (or replace) an inbox's webhook. A new address starts fresh: active, no failures, no queued events. */
  setWebhook(inboxId: string, url: string, secret: string, at: number): void {
    this.db
      .prepare(
        `INSERT INTO webhooks (inbox_id, url, secret, status, failures, created_at) VALUES (?,?,?,'active',0,?)
         ON CONFLICT (inbox_id) DO UPDATE SET url = excluded.url, secret = excluded.secret, status = 'active', disabled_reason = NULL, failures = 0, last_attempt_at = NULL, last_result = NULL, created_at = excluded.created_at`,
      )
      .run(inboxId, url, secret, at);
    this.db.prepare("DELETE FROM webhook_deliveries WHERE inbox_id = ?").run(inboxId);
  }
  webhook(inboxId: string): Webhook | undefined {
    return toWebhook(this.db.prepare("SELECT * FROM webhooks WHERE inbox_id = ?").get(inboxId) as Row | undefined);
  }
  deleteWebhook(inboxId: string): boolean {
    this.db.prepare("DELETE FROM webhook_deliveries WHERE inbox_id = ?").run(inboxId);
    return Number(this.db.prepare("DELETE FROM webhooks WHERE inbox_id = ?").run(inboxId).changes) > 0;
  }
  webhookResult(inboxId: string, ok: boolean, result: string, at: number): void {
    this.db
      .prepare("UPDATE webhooks SET failures = CASE WHEN ? THEN 0 ELSE failures + 1 END, last_attempt_at = ?, last_result = ? WHERE inbox_id = ?")
      .run(ok ? 1 : 0, at, result, inboxId);
  }
  disableWebhook(inboxId: string, reason: string): void {
    this.db.prepare("UPDATE webhooks SET status = 'disabled', disabled_reason = ? WHERE inbox_id = ?").run(reason, inboxId);
    this.db.prepare("DELETE FROM webhook_deliveries WHERE inbox_id = ?").run(inboxId);
  }
  queueDelivery(d: WebhookDelivery): void {
    this.db.prepare("INSERT INTO webhook_deliveries (id, inbox_id, payload, attempts, next_at, created_at) VALUES (?,?,?,?,?,?)").run(d.id, d.inbox_id, d.payload, d.attempts, d.next_at, d.created_at);
  }
  pendingDeliveries(inboxId: string): number {
    return Number((this.db.prepare("SELECT COUNT(*) AS n FROM webhook_deliveries WHERE inbox_id = ?").get(inboxId) as Row).n);
  }
  dueDeliveries(now: number, limit: number): WebhookDelivery[] {
    return (this.db.prepare("SELECT * FROM webhook_deliveries WHERE next_at <= ? ORDER BY next_at LIMIT ?").all(now, limit) as Row[]).map((r) => ({
      id: r.id as string,
      inbox_id: r.inbox_id as string,
      payload: r.payload as string,
      attempts: Number(r.attempts),
      next_at: Number(r.next_at),
      created_at: Number(r.created_at),
    }));
  }
  nextDeliveryAt(): number | undefined {
    const r = this.db.prepare("SELECT MIN(next_at) AS t FROM webhook_deliveries").get() as Row | undefined;
    return r?.t === null || r?.t === undefined ? undefined : Number(r.t);
  }
  retryDelivery(id: string, attempts: number, nextAt: number): void {
    this.db.prepare("UPDATE webhook_deliveries SET attempts = ?, next_at = ? WHERE id = ?").run(attempts, nextAt, id);
  }
  removeDelivery(id: string): void {
    this.db.prepare("DELETE FROM webhook_deliveries WHERE id = ?").run(id);
  }

  // Operator usage view ---------------------------------------------------------
  /** Numbers for the operator's usage report (no personal data). */
  stats(sinceDay: number, sinceWeek: number) {
    const one = (sql: string, ...p: (string | number)[]) => Number((this.db.prepare(sql).get(...p) as Row).n);
    const groups = (sql: string) => Object.fromEntries((this.db.prepare(sql).all() as Row[]).map((r) => [r.k as string, Number(r.n)]));
    return {
      accounts: {
        total: one("SELECT COUNT(*) AS n FROM accounts WHERE id != 'acct_system'"),
        new_24h: one("SELECT COUNT(*) AS n FROM accounts WHERE id != 'acct_system' AND created_at >= ?", sinceDay),
        new_7d: one("SELECT COUNT(*) AS n FROM accounts WHERE id != 'acct_system' AND created_at >= ?", sinceWeek),
        by_status: groups("SELECT status AS k, COUNT(*) AS n FROM accounts WHERE id != 'acct_system' GROUP BY status"),
        by_origin: groups("SELECT origin AS k, COUNT(*) AS n FROM accounts WHERE id != 'acct_system' GROUP BY origin"),
      },
      inboxes: {
        by_status: groups("SELECT status AS k, COUNT(*) AS n FROM inboxes WHERE account_id != 'acct_system' GROUP BY status"),
        new_24h: one("SELECT COUNT(*) AS n FROM inboxes WHERE account_id != 'acct_system' AND created_at >= ?", sinceDay),
      },
      domains: groups("SELECT status AS k, COUNT(*) AS n FROM domains WHERE account_id IS NOT NULL GROUP BY status"),
      webhooks: groups("SELECT status AS k, COUNT(*) AS n FROM webhooks GROUP BY status"),
      webhook_queue: one("SELECT COUNT(*) AS n FROM webhook_deliveries"),
      reports: { total: one("SELECT COUNT(*) AS n FROM abuse_reports"), last_7d: one("SELECT COUNT(*) AS n FROM abuse_reports WHERE created_at >= ?", sinceWeek) },
    };
  }
  /** Sum of one day's counters whose subject starts with a prefix (e.g. "send:" = all inboxes' sends). */
  usageByPrefix(prefix: string, day: string): number {
    return Number((this.db.prepare("SELECT COALESCE(SUM(count), 0) AS n FROM usage WHERE day = ? AND substr(subject, 1, ?) = ?").get(day, prefix.length, prefix) as Row).n);
  }
  pausedInboxes(): { address: string; reason: string | null }[] {
    return (this.db.prepare("SELECT address, pause_reason FROM inboxes WHERE status = 'paused' ORDER BY created_at DESC LIMIT 20").all() as Row[]).map((r) => ({
      address: r.address as string,
      reason: (r.pause_reason as string | null) ?? null,
    }));
  }
}
