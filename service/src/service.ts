/**
 * The service itself: accounts, inboxes, domains, sending, receiving, limits
 * and abuse handling. The HTTP API (http.ts) and the SMTP server (smtp.ts)
 * are thin layers over this class.
 */
import { authenticate, dkimSign } from "mailauth";
import {
  type MailpactPolicy,
  buildKeysFile,
  dkimHeadersToSign,
  inspectUnverifiedIntent,
  isStopRequest,
  parseMessage,
  sameAddress,
  validateKeysFile,
} from "mailpact";
import type { DnsResolver, ServiceConfig } from "./config.js";
import { type Account, type Domain, type Inbox, Store } from "./db.js";
import { type DnsRecordToAdd, type RecordCheck, checkRecords, dkimKeyFromPem, generateDkimKey, keysUrl, recordsFor, serviceResolver } from "./dns.js";
import type { OutboundTransport } from "./transport.js";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { DISABLE_AFTER_FAILURES, MAX_ATTEMPTS, TIMEOUT_MS, checkWebhookHost, checkWebhookUrl, newWebhookSecret, retryDelay, signWebhook } from "./webhooks.js";
import { ApiError, ipBucket, isEmail, newCode, newId, newSecret, nextReset, sameSecret, sha256, utcDay, utcDayMinus, validDomain, validLocalPart } from "./util.js";

/** A public JSON Web Key (RFC 7517), only the fields we use. */
interface JWK {
  kty?: string;
  crv?: string;
  x?: string;
  y?: string;
  kid?: string;
  use?: string;
  alg?: string;
  [k: string]: unknown;
}

export const SYSTEM_ACCOUNT = "acct_system";
/** pause_reason when the owner paused an inbox themselves (they can resume it). */
export const OWNER_PAUSE = "paused by its owner";
/** Minutes a web inbox sign-in link works. */
export const WEB_LOGIN_MINUTES = 15;
/** Mailpact intent types; [] means "not listed in the public policy" (senders then treat the address as a person). */
export const DEFAULT_ACCEPTS = ["*"];

export interface SendOutcome {
  id: string;
  /** Recipients of a message the owner must approve first (nothing was sent yet). */
  held?: string[];
  accepted: string[];
  rejected: string[];
  /** Why each rejected recipient was rejected. */
  reasons: Record<string, string>;
  /** The Message-ID each recipient got, where the sending service replaced ours. */
  messageIds?: Record<string, string>;
}

export interface ReceiveContext {
  ip: string;
  helo: string;
  mailFrom: string;
  rcpts: string[];
}

export interface UsageReport {
  day: string;
  resets_at: string;
  sent: number;
  limit: number;
  account_sent: number;
  account_limit: number;
}

function stripHeaders(raw: Buffer, shouldDrop: (name: string, value: string) => boolean): Buffer {
  const s = raw.toString("latin1");
  const m = /\r?\n\r?\n/.exec(s);
  const headEnd = m ? m.index : s.length;
  const head = s.slice(0, headEnd);
  const rest = s.slice(headEnd);
  const lines = head.split(/\r?\n/);
  const fields: string[] = [];
  for (const line of lines) {
    if (/^[ \t]/.test(line) && fields.length) fields[fields.length - 1] += `\r\n${line}`;
    else fields.push(line);
  }
  const kept = fields.filter((f) => {
    const i = f.indexOf(":");
    if (i <= 0) return true;
    return !shouldDrop(f.slice(0, i).trim(), f.slice(i + 1));
  });
  return Buffer.from(kept.join("\r\n") + rest, "latin1");
}

/**
 * An outside mail provider that has to know each customer domain before it
 * will send or receive its mail (Amazon SES on the Cloudflare deployment).
 */
export interface DomainMailProvider {
  /** Shown in the domain's check list, e.g. "Amazon SES". */
  readonly name: string;
  /** Register the (DNS-verified) domain; "ready" once the provider will send and receive its mail. */
  register(d: Domain): Promise<"ready" | "pending" | "failed" | "missing">;
  remove(name: string): Promise<void>;
}

export class MailService {
  readonly store: Store;
  readonly resolver: DnsResolver;
  readonly transport: OutboundTransport;
  readonly domainProvider: DomainMailProvider | undefined;
  constructor(
    readonly cfg: ServiceConfig,
    opts: { store: Store; transport: OutboundTransport; domainProvider?: DomainMailProvider },
  ) {
    this.store = opts.store;
    this.transport = opts.transport;
    this.domainProvider = opts.domainProvider;
    this.resolver = serviceResolver(cfg, this.store, cfg.resolver);
    this.ensureServiceDomain();
  }

  now(): number {
    return this.cfg.now?.() ?? Date.now();
  }

  close(): void {
    this.transport.close?.();
    this.store.close();
  }

  /** First start: create the service domain's DKIM key and the abuse@ and postmaster@ inboxes. */
  private ensureServiceDomain(): void {
    const name = this.cfg.serviceDomain;
    if (!this.store.domain(name)) {
      const k = this.cfg.dkimPrivateKey ? dkimKeyFromPem(this.cfg.dkimPrivateKey) : generateDkimKey();
      this.store.insertDomain({
        name,
        account_id: null,
        status: "verified",
        verify_token: "",
        dkim_selector: this.cfg.dkimSelector,
        dkim_private_pem: k.privatePem,
        dkim_public_b64: k.publicB64,
        created_at: this.now(),
        verified_at: this.now(),
      });
    }
    if (!this.store.account(SYSTEM_ACCOUNT))
      this.store.insertAccount({
        id: SYSTEM_ACCOUNT,
        owner_email: `abuse@${name}`,
        owner_name: `${this.cfg.serviceName} operators`,
        status: "active",
        origin: "person",
        created_at: this.now(),
        api_key_hash: sha256(newSecret("mps_acct")),
        verify_code_hash: null,
        signup_ip: null,
      });
    for (const lp of ["abuse", "postmaster"]) {
      const address = `${lp}@${name}`;
      if (!this.store.addressTaken(address))
        this.store.insertInbox({
          id: newId("inbox"),
          account_id: SYSTEM_ACCOUNT,
          local_part: lp,
          domain: name,
          address,
          display_name: `${this.cfg.serviceName} ${lp}`,
          status: "active",
          pause_reason: null,
          accepts: [],
          hold_outgoing: false,
          disclosure_line: true,
          created_at: this.now(),
          token_hash: sha256(newSecret("mps_inbox")),
        });
    }
  }

  // ---------------------------------------------------------------------------
  // Accounts

  // ---------------------------------------------------------------------------
  // Invites

  /** A new single-use invite code (shown once; only its hash is stored). */
  createInvite(note?: unknown): string {
    const code = `mps_invite_${randomBytes(12).toString("base64url")}`;
    this.store.insertInvite(sha256(code), typeof note === "string" ? note.slice(0, 200) : null, this.now());
    return code;
  }

  /** Email fresh invite codes to the operator, so they never appear in a (public) log. */
  async mailInvites(to: unknown, count: number, note?: unknown): Promise<void> {
    if (!isEmail(to)) throw new ApiError(400, "invalid_email", "email_to must be an email address");
    const codes = Array.from({ length: count }, () => this.createInvite(note));
    const ok = await this.sendSystemMail(
      to.toLowerCase(),
      `${codes.length} new ${this.cfg.serviceName} invite code${codes.length === 1 ? "" : "s"}`,
      `Here are the invite codes you asked for. Each works once. Give one to each person or agent you want to let in.\n\n${codes.join("\n")}\n\nAnyone who has a code can sign up, so share them privately.\n`,
    );
    if (!ok) {
      for (const c of codes) this.store.db.prepare("UPDATE invites SET used_by = 'revoked', used_at = ? WHERE code_hash = ?").run(this.now(), sha256(c));
      throw new ApiError(502, "not_sent", "The invite email could not be sent, so the new codes were cancelled. Check that the address can get mail from this service (on Cloudflare's free plan it must be a verified destination address).");
    }
  }

  /**
   * Waitlist: someone asks for an invite from the website. Stores only the
   * email and the time, sends no mail (so it can't be used to mail strangers),
   * and answers the same whether or not the email was already there.
   */
  joinWaitlist(input: { email?: unknown }, rawIp: string): { joined: true } {
    const l = this.cfg.limits;
    if (!isEmail(input.email)) throw new ApiError(400, "invalid_email", "Send a valid email address as \"email\" (at most 254 characters)");
    const email = input.email.trim().toLowerCase();
    const day = utcDay(this.now());
    const net = `waitlist-ip:${ipBucket(rawIp)}`;
    if (this.store.usage(net, day) >= l.waitlistPerIpPerDay) throw new ApiError(429, "waitlist_limit", "Too many waitlist sign-ups from this network today. Try again tomorrow.", { resets_at: nextReset(this.now()) });
    this.store.addUsage(net, day);
    if (l.waitlistPerDay <= 0 || this.store.usage("waitlist", day) >= l.waitlistPerDay || this.store.waitlistSize() >= l.waitlistMax)
      throw new ApiError(429, "waitlist_full", "The waitlist is full for today. Try again tomorrow.", { resets_at: nextReset(this.now()) });
    if (this.store.addToWaitlist(email, this.now())) this.store.addUsage("waitlist", day);
    return { joined: true };
  }

  /** In invite mode, refuse a signup without an unused invite code. Returns the code's hash to mark used later. */
  private checkInvite(invite: unknown): string | null {
    if (this.cfg.signups === "open") return null;
    if (typeof invite !== "string" || !invite) throw new ApiError(403, "invite_required", `${this.cfg.serviceName} is invite-only for now. Ask the operator for an invite code and send it as "invite".`);
    const hash = sha256(invite.trim());
    if (!this.store.inviteUnused(hash)) throw new ApiError(403, "invalid_invite", "That invite code is not valid or was already used");
    return hash;
  }

  async signup(input: { owner_email?: unknown; owner_name?: unknown; invite?: unknown; challenge?: unknown; nonce?: unknown }, rawIp: string): Promise<{ account: Account; apiKey: string }> {
    const ip = ipBucket(rawIp);
    if (!isEmail(input.owner_email)) throw new ApiError(400, "invalid_email", "owner_email must be your own email address (you are the person responsible for your agents)");
    const ownerEmail = input.owner_email.toLowerCase();
    if (ownerEmail.endsWith(`@${this.cfg.serviceDomain}`) || this.store.domain(ownerEmail.split("@")[1]!))
      throw new ApiError(400, "invalid_email", "owner_email must be an address outside this service, so it reaches a person");
    if (this.store.optedOut(ownerEmail)) throw new ApiError(403, "owner_opted_out", "This person has asked not to get sign-up mail from this service");
    const invite = this.checkInvite(input.invite);
    // With open sign-ups, a small proof-of-work puzzle (as for agent sign-ups) makes mass sign-ups slow and costly.
    if (this.cfg.signups === "open") this.checkPow(input.challenge, input.nonce);
    const day = utcDay(this.now());
    if (this.store.usage(`signup-ip:${ip}`, day) >= this.cfg.limits.signupsPerIpPerDay)
      throw new ApiError(429, "signup_limit", "Too many new accounts from this network today. Try again tomorrow.", { resets_at: nextReset(this.now()) });
    if (this.store.usage(`signup-owner:${ownerEmail}`, day) >= this.cfg.limits.signupsPerOwnerPerDay)
      throw new ApiError(429, "owner_limit", "Too many sign-ups named this email address today. Try again tomorrow.", { resets_at: nextReset(this.now()) });
    this.checkSystemMailBudget();
    this.store.addUsage(`signup-ip:${ip}`, day);
    this.store.addUsage(`signup-owner:${ownerEmail}`, day);
    const apiKey = newSecret("mps_acct");
    const code = newCode();
    const account: Account = {
      id: newId("acct"),
      owner_email: ownerEmail,
      owner_name: typeof input.owner_name === "string" ? input.owner_name.slice(0, 100) : null,
      status: "pending",
      origin: "person",
      created_at: this.now(),
    };
    this.store.insertAccount({ ...account, api_key_hash: sha256(apiKey), verify_code_hash: sha256(code), signup_ip: ip });
    if (invite) this.store.useInvite(invite, account.id, this.now());
    await this.sendSystemMail(
      ownerEmail,
      `Your ${this.cfg.serviceName} confirmation code: ${code}`,
      `Hello,\n\nSomeone (hopefully you) created a ${this.cfg.serviceName} account for AI agents and named this address as the responsible person.\n\nYour confirmation code is: ${code}\n\nIf this was not you, ignore this email, or reply to abuse@${this.cfg.serviceDomain}.\n`,
    );
    return { account, apiKey };
  }

  // ---------------------------------------------------------------------------
  // Agent self-signup
  //
  // An agent can sign itself up with no person at the keyboard. It must name the
  // person responsible for it (Mailpact's Agent-of rule) and solve a small
  // proof-of-work puzzle (costly for spammers making thousands, trivial for one
  // agent). It gets an inbox at once, but until that person clicks the link we
  // email them, the inbox can only write to that person, a few times a day, and
  // it is not listed in the public policy. Unconfirmed inboxes stop after
  // agentClaimHours. The person can also say "this wasn't me" and block all
  // future agent signups that name them.

  private powKey(): Buffer {
    return Buffer.from(this.store.setting("pow-key", () => randomBytes(32).toString("base64")), "base64");
  }

  powChallenge(): { challenge: string; difficulty: number; expires_at: string; algorithm: string; how: string } {
    const bits = this.cfg.limits.agentSignupPowBits;
    const exp = this.now() + 10 * 60 * 1000;
    const payload = `v1.${exp}.${bits}.${randomBytes(12).toString("base64url")}`;
    const mac = createHmac("sha256", this.powKey()).update(payload).digest("base64url");
    return {
      challenge: `${payload}.${mac}`,
      difficulty: bits,
      expires_at: new Date(exp).toISOString(),
      algorithm: "sha256",
      how: `Find a nonce (any string of up to 64 letters/digits) so that SHA-256 of "<challenge>:<nonce>" starts with ${bits} zero bits. Send challenge and nonce with POST /v0/agent-signup within 10 minutes. Each challenge works once.`,
    };
  }

  private checkPow(challenge: unknown, nonce: unknown): void {
    const bad = (msg: string) => new ApiError(400, "bad_proof_of_work", msg);
    if (typeof challenge !== "string" || typeof nonce !== "string" || !/^[A-Za-z0-9]{1,64}$/.test(nonce)) throw bad("Send challenge (from GET /v0/agent-signup/challenge) and nonce");
    const i = challenge.lastIndexOf(".");
    const payload = challenge.slice(0, i);
    const mac = createHmac("sha256", this.powKey()).update(payload).digest("base64url");
    if (i < 0 || !sameSecret(mac, challenge.slice(i + 1))) throw bad("That challenge was not issued by this service");
    const [v, exp, bits] = payload.split(".");
    if (v !== "v1" || Number(exp) < this.now()) throw bad("That challenge has expired; get a new one");
    const expDay = utcDay(Number(exp));
    if (this.store.usage(`pow:${challenge.slice(i + 1)}`, expDay) > 0) throw bad("That challenge was already used; get a new one");
    if (leadingZeroBits(sha256Bytes(`${challenge}:${nonce}`)) < Number(bits)) throw bad("The nonce does not solve the challenge");
    this.store.addUsage(`pow:${challenge.slice(i + 1)}`, expDay);
  }

  async agentSignup(
    input: { owner_email?: unknown; local_part?: unknown; display_name?: unknown; accepts?: unknown; signing_keys?: unknown; challenge?: unknown; nonce?: unknown; invite?: unknown },
    rawIp: string,
  ): Promise<{ account: Account; inbox: Inbox; token: string; claimExpires: string }> {
    const ip = ipBucket(rawIp);
    if (!isEmail(input.owner_email)) throw new ApiError(400, "invalid_email", "owner_email must be the email address of the person responsible for this agent");
    const owner = input.owner_email.toLowerCase();
    if (owner.endsWith(`@${this.cfg.serviceDomain}`) || this.store.domain(owner.split("@")[1]!))
      throw new ApiError(400, "invalid_email", "owner_email must be a person's address outside this service");
    if (this.store.optedOut(owner)) throw new ApiError(403, "owner_opted_out", "This person has asked not to be named by agents signing up here");
    const invite = this.checkInvite(input.invite);
    this.checkPow(input.challenge, input.nonce);
    const day = utcDay(this.now());
    if (this.store.usage(`signup-ip:${ip}`, day) >= this.cfg.limits.signupsPerIpPerDay)
      throw new ApiError(429, "signup_limit", "Too many new accounts from this network today. Try again tomorrow.", { resets_at: nextReset(this.now()) });
    if (this.store.usage(`agent-signup-owner:${owner}`, day) >= this.cfg.limits.agentSignupsPerOwnerPerDay)
      throw new ApiError(429, "owner_limit", "Too many agents named this person today. Try again tomorrow.", { resets_at: nextReset(this.now()) });
    if (input.local_part !== undefined && typeof input.local_part !== "string") throw new ApiError(400, "invalid_local_part", "local_part must be a string");
    this.checkSystemMailBudget();

    const claim = randomBytes(24).toString("base64url");
    const account: Account = { id: newId("acct"), owner_email: owner, owner_name: null, status: "pending", origin: "agent", created_at: this.now() };
    // The agent never gets the account key: only the person does, when they confirm.
    this.store.insertAccount({ ...account, api_key_hash: sha256(newSecret("mps_acct")), verify_code_hash: null, signup_ip: ip, claim_token_hash: sha256(claim) });
    if (invite) this.store.useInvite(invite, account.id, this.now());
    let created: { inbox: Inbox; token: string };
    try {
      created = this.createInbox(account, { local_part: input.local_part, display_name: input.display_name, accepts: input.accepts });
      if (input.signing_keys !== undefined) this.setSigningKeys(account, created.inbox.id, input.signing_keys);
    } catch (e) {
      // Undo completely, so a mistake (say, a bad key) does not use up the name.
      for (const i of this.store.inboxesOf(account.id)) this.store.deleteSigningKeys(i.id);
      this.store.db.prepare("DELETE FROM inboxes WHERE account_id = ?").run(account.id);
      this.store.db.prepare("DELETE FROM accounts WHERE id = ?").run(account.id);
      throw e;
    }
    this.store.addUsage(`signup-ip:${ip}`, day);
    this.store.addUsage(`agent-signup-owner:${owner}`, day);
    const claimExpires = new Date(this.now() + this.cfg.limits.agentClaimHours * 3600_000).toISOString();
    const link = `${this.cfg.publicBaseUrl}/claim/${claim}`;
    await this.sendSystemMail(
      owner,
      `An AI agent named you as its responsible person: ${created.inbox.address}`,
      `Hello,\n\nAn AI agent just signed itself up for ${this.cfg.serviceName} and took the address ${created.inbox.address}. It named you as the person responsible for it.\n\nIf this is your agent, confirm it here (the page has a button; opening it changes nothing):\n${link}\n\nUntil you confirm, the agent can only email you, at most ${this.cfg.limits.agentPendingSendsPerDay} times a day. If nobody confirms by ${claimExpires}, the address stops working.\n\nIf this is not your agent, open the same link and choose "This wasn't me". You can also block all future agents from naming you.\n`,
    );
    return { account, inbox: created.inbox, token: created.token, claimExpires };
  }

  /** What the claim page shows. */
  claimInfo(claim: string): { account: Account; inboxes: Inbox[]; expired: boolean } {
    const account = this.store.accountByClaimHash(sha256(claim));
    if (!account || account.status !== "pending") throw new ApiError(404, "not_found", "This link is not valid any more. It may already have been used.");
    return { account, inboxes: this.store.inboxesOf(account.id), expired: this.claimExpired(account) };
  }

  /** The person confirms: full limits, and they get the account API key (shown once). */
  claimConfirm(claim: string): { account: Account; apiKey: string; inboxes: Inbox[] } {
    const { account, inboxes } = this.claimInfo(claim);
    const apiKey = newSecret("mps_acct");
    this.store.claimAccount(account.id, sha256(apiKey));
    return { account: { ...account, status: "active" }, apiKey, inboxes };
  }

  /** "This wasn't me": the inbox is deleted, and optionally no agent may name this person again. */
  claimReject(claim: string, blockFuture: boolean): void {
    const { account, inboxes } = this.claimInfo(claim);
    for (const i of inboxes) {
      this.store.setInboxStatus(i.id, "deleted", "the named owner said it was not their agent");
      this.store.deleteSigningKeys(i.id);
    }
    this.store.rejectAccount(account.id);
    if (blockFuture) this.store.optOut(account.owner_email, this.now());
  }

  awaitingOwner(account: Account): boolean {
    return account.origin === "agent" && account.status === "pending";
  }

  claimExpired(account: Account): boolean {
    return this.awaitingOwner(account) && this.now() - account.created_at > this.cfg.limits.agentClaimHours * 3600_000;
  }

  verifyAccount(account: Account, code: unknown): Account {
    if (account.status === "active") return account;
    if (account.status === "suspended") throw new ApiError(403, "suspended", "This account is suspended");
    const hash = this.store.accountVerifyHash(account.id);
    const day = utcDay(this.now());
    if (this.store.usage(`verify-try:${account.id}`, day) >= 10) throw new ApiError(429, "too_many_tries", "Too many wrong codes today");
    if (typeof code !== "string" || !hash || !sameSecret(sha256(code.trim()), hash)) {
      this.store.addUsage(`verify-try:${account.id}`, day);
      throw new ApiError(400, "wrong_code", "That confirmation code is not right");
    }
    this.store.setAccountStatus(account.id, "active");
    return { ...account, status: "active" };
  }

  accountForKey(key: string): Account | undefined {
    return this.store.accountByKeyHash(sha256(key));
  }

  inboxForToken(token: string): Inbox | undefined {
    return this.store.inboxByTokenHash(sha256(token));
  }

  // ---------------------------------------------------------------------------
  // Domains

  /** May this account add its own domains? */
  customDomainsFor(account: Pick<Account, "owner_email">): boolean {
    if (!this.cfg.allowCustomDomains) return false;
    if (!this.cfg.customDomainsOperatorOnly) return true;
    return !!this.cfg.operatorEmail && account.owner_email.toLowerCase() === this.cfg.operatorEmail.toLowerCase();
  }

  async addDomain(account: Account, name: unknown): Promise<{ domain: Domain; records: DnsRecordToAdd[] }> {
    if (!this.customDomainsFor(account))
      throw new ApiError(403, "custom_domains_off", `This deployment can't host your own domain yet. Use an address on ${this.cfg.serviceDomain} instead.`);
    if (typeof name !== "string" || !validDomain(name.toLowerCase())) throw new ApiError(400, "invalid_domain", "Give a domain name such as example.com (internationalized names in xn-- form)");
    const d = name.toLowerCase().replace(/\.$/, "");
    if (d === this.cfg.serviceDomain || d.endsWith(`.${this.cfg.serviceDomain}`)) throw new ApiError(400, "invalid_domain", "That is this service's own domain");
    const existing = this.store.domain(d);
    if (existing) {
      if (existing.account_id === account.id) return { domain: existing, records: recordsFor(this.cfg, existing) };
      if (existing.status === "verified") throw new ApiError(409, "domain_taken", "Another account has already verified this domain");
      // Unverified claims never block the real owner: the first account to prove ownership wins.
    }
    if (this.store.domainsOf(account.id).length >= 5) throw new ApiError(429, "domain_limit", "An account can add at most 5 domains");
    const k = generateDkimKey();
    const domain: Domain = {
      name: d,
      account_id: account.id,
      status: "pending",
      verify_token: newId("v").slice(2),
      dkim_selector: this.cfg.dkimSelector,
      dkim_private_pem: k.privatePem,
      dkim_public_b64: k.publicB64,
      created_at: this.now(),
      verified_at: null,
    };
    if (existing) {
      // The earlier, never-verified claim may have reached the provider with its own DKIM key.
      if (this.domainProvider) await this.domainProvider.remove(d).catch(() => {});
      this.store.deleteDomain(d);
    }
    this.store.insertDomain(domain);
    return { domain, records: recordsFor(this.cfg, domain) };
  }

  ownDomain(account: Account, name: string): Domain {
    const d = this.store.domain(name);
    if (!d || d.account_id !== account.id) throw new ApiError(404, "not_found", "No such domain on this account");
    return d;
  }

  async verifyDomain(account: Account, name: string): Promise<{ domain: Domain; checks: RecordCheck[]; verified: boolean }> {
    const d = this.ownDomain(account, name);
    // Ownership is checked against the real DNS (cfg.resolver in tests), never against our own answers.
    const checks = await checkRecords(this.cfg, d, this.cfg.resolver ?? defaultResolver);
    // Only once the DNS proves ownership is the domain registered with the sending provider.
    if (this.domainProvider && checks.filter((c) => c.required).every((c) => c.ok)) {
      let state: string;
      try {
        state = await this.domainProvider.register(d);
      } catch (e) {
        console.error(`${this.domainProvider.name} could not register ${d.name}: ${(e as Error).message}`);
        state = "error";
      }
      const found =
        state === "ready" ? ["ready"] : state === "pending" ? ["still checking your DKIM record (usually a few minutes; check again soon)"] : state === "failed" ? ["could not find your DKIM record; check it, then verify again"] : ["not reachable right now; try again in a few minutes"];
      checks.push({ name: this.domainProvider.name, type: "PROVIDER", required: true, ok: state === "ready", found });
    }
    const verified = checks.filter((c) => c.required).every((c) => c.ok);
    if (verified && d.status !== "verified") {
      const other = this.store.domain(d.name);
      if (other && other.account_id !== account.id && other.status === "verified") throw new ApiError(409, "domain_taken", "Another account verified this domain first");
      this.store.markDomainVerified(d.name, this.now());
    }
    return { domain: this.store.domain(d.name)!, checks, verified };
  }

  async deleteDomain(account: Account, name: string): Promise<void> {
    const d = this.ownDomain(account, name);
    if (this.store.inboxesOnDomain(d.name).length) throw new ApiError(409, "domain_in_use", "Delete this domain's inboxes first");
    // Never remove a domain the provider still knows another account by (only the verified owner's delete counts).
    if (this.domainProvider && d.status === "verified") await this.domainProvider.remove(d.name);
    this.store.deleteDomain(d.name);
  }

  // ---------------------------------------------------------------------------
  // Inboxes

  createInbox(account: Account, input: { local_part?: unknown; domain?: unknown; display_name?: unknown; accepts?: unknown }): { inbox: Inbox; token: string } {
    if (account.status === "suspended") throw new ApiError(403, "suspended", "This account is suspended");
    if (typeof input.local_part !== "string") throw new ApiError(400, "invalid_local_part", "local_part is required: the name before the @");
    const lp = input.local_part.trim().toLowerCase();
    if (!validLocalPart(lp)) throw new ApiError(400, "invalid_local_part", "Use 1-64 letters, digits, dots, dashes, underscores or plus signs, starting and ending with a letter or digit");
    const domainName = typeof input.domain === "string" && input.domain ? input.domain.toLowerCase() : this.cfg.serviceDomain;
    if (domainName === this.cfg.serviceDomain) {
      if (this.cfg.reservedLocalParts.includes(lp)) throw new ApiError(409, "reserved", `"${lp}" is reserved on ${this.cfg.serviceDomain}`);
    } else {
      const d = this.store.domain(domainName);
      if (!d || d.account_id !== account.id) throw new ApiError(404, "unknown_domain", "Add that domain to your account first (POST /v0/domains)");
      if (d.status !== "verified") throw new ApiError(409, "domain_not_verified", "Add the DNS records and verify the domain first (POST /v0/domains/{domain}/verify)");
    }
    const address = `${lp}@${domainName}`;
    if (this.store.addressTaken(address)) throw new ApiError(409, "address_taken", `${address} is taken`);
    if (this.store.inboxesOf(account.id).length >= this.cfg.limits.inboxesPerAccount)
      throw new ApiError(429, "inbox_limit", `An account can have at most ${this.cfg.limits.inboxesPerAccount} inboxes`);
    const accepts = this.validAccepts(input.accepts ?? DEFAULT_ACCEPTS);
    const token = newSecret("mps_inbox");
    const inbox: Inbox = {
      id: newId("inbox"),
      account_id: account.id,
      local_part: lp,
      domain: domainName,
      address,
      display_name: typeof input.display_name === "string" ? input.display_name.slice(0, 100) : null,
      status: "active",
      pause_reason: null,
      accepts,
      hold_outgoing: false,
      disclosure_line: true,
      created_at: this.now(),
    };
    this.store.insertInbox({ ...inbox, token_hash: sha256(token) });
    return { inbox, token };
  }

  private validAccepts(v: unknown): string[] {
    if (!Array.isArray(v) || v.length > 50 || !v.every((t) => typeof t === "string" && /^(\*|[a-z0-9-]+(\.[a-z0-9-]+)*(\.\*)?|[a-z][a-z0-9+.-]*:[^\s]+)$/.test(t)))
      throw new ApiError(400, "invalid_accepts", 'accepts must be a list of intent types or patterns, like ["schedule.*", "info.request"], or [] to stay unlisted');
    return v as string[];
  }

  ownInbox(account: Account, id: string): Inbox {
    const i = this.store.inbox(id);
    if (!i || i.account_id !== account.id || i.status === "deleted") throw new ApiError(404, "not_found", "No such inbox on this account");
    return i;
  }

  deleteInbox(account: Account, id: string): void {
    const i = this.ownInbox(account, id);
    this.store.setInboxStatus(i.id, "deleted", "deleted by owner");
    this.store.deleteSigningKeys(i.id);
    this.store.deleteMessagesOf(i.id);
    this.store.deleteWebhook(i.id);
  }

  rotateToken(account: Account, id: string): string {
    const i = this.ownInbox(account, id);
    const token = newSecret("mps_inbox");
    this.store.setInboxToken(i.id, sha256(token));
    return token;
  }

  setAccepts(account: Account, id: string, accepts: unknown): Inbox {
    const i = this.ownInbox(account, id);
    this.store.setInboxAccepts(i.id, this.validAccepts(accepts));
    return this.store.inbox(i.id)!;
  }

  /**
   * Publish the agent's PUBLIC intent-signing keys in the domain's
   * mailpact-keys.json. The private key stays with the agent (the MCP server).
   */
  setSigningKeys(account: Account, id: string, keys: unknown): object[] {
    const i = this.ownInbox(account, id);
    if (!Array.isArray(keys) || keys.length < 1 || keys.length > 3) throw new ApiError(400, "invalid_keys", "keys must be a list of 1 to 3 public JWKs (old and new during a key change)");
    const v = validateKeysFile({ mailpact: "0.1", keys });
    if (!v.ok) throw new ApiError(400, "invalid_keys", v.errors.join("; "));
    const clean: JWK[] = [];
    for (const k of keys as JWK[]) {
      const kid = k.kid;
      if (typeof kid !== "string" || !/^[A-Za-z0-9._-]{1,64}$/.test(kid)) throw new ApiError(400, "invalid_keys", "Each key needs a kid of 1-64 letters, digits, dots, dashes or underscores");
      const okp = k.kty === "OKP" && k.crv === "Ed25519" && typeof k.x === "string";
      const ec = k.kty === "EC" && k.crv === "P-256" && typeof k.x === "string" && typeof k.y === "string";
      if (!okp && !ec) throw new ApiError(400, "invalid_keys", "Keys must be Ed25519 (recommended) or P-256 public keys");
      const owner = this.store.signingKey(kid);
      if (owner && owner.inbox_id !== i.id) throw new ApiError(409, "kid_taken", `Key id ${kid} is already used by another inbox`);
      clean.push(okp ? { kty: "OKP", crv: "Ed25519", x: k.x!, kid, use: "sig", alg: "EdDSA" } : { kty: "EC", crv: "P-256", x: k.x!, y: k.y!, kid, use: "sig", alg: "ES256" });
    }
    this.store.deleteSigningKeys(i.id);
    for (const k of clean) this.store.upsertSigningKey(k.kid!, i.id, i.domain, k, this.now());
    return clean;
  }

  // ---------------------------------------------------------------------------
  // Limits

  private sendLimit(inbox: Inbox, account: Account): number {
    if (this.awaitingOwner(account)) return this.cfg.limits.agentPendingSendsPerDay;
    return account.status === "active" ? this.cfg.limits.sendsPerInboxPerDay : this.cfg.limits.sendsPerInboxPerDayUnverified;
  }

  usage(inbox: Inbox): UsageReport {
    const account = this.store.account(inbox.account_id)!;
    const day = utcDay(this.now());
    return {
      day,
      resets_at: nextReset(this.now()),
      sent: this.store.usage(`send:${inbox.id}`, day),
      limit: this.sendLimit(inbox, account),
      account_sent: this.store.usage(`send-acct:${account.id}`, day),
      account_limit: this.cfg.limits.sendsPerAccountPerDay,
    };
  }

  private pause(inbox: Inbox, reason: string): void {
    this.store.setInboxStatus(inbox.id, "paused", reason);
  }

  // ---------------------------------------------------------------------------
  // Owner controls (the web inbox)

  /** The owner stops an inbox from sending (receiving goes on). */
  ownerPause(account: Account, id: string): Inbox {
    const i = this.ownInbox(account, id);
    if (i.status === "active") this.store.setInboxStatus(i.id, "paused", OWNER_PAUSE);
    return this.store.inbox(i.id)!;
  }

  /** The owner lets it send again. Only their own pause: an abuse pause needs an operator. */
  ownerResume(account: Account, id: string): Inbox {
    const i = this.ownInbox(account, id);
    if (i.status === "paused" && i.pause_reason !== OWNER_PAUSE)
      throw new ApiError(409, "operator_pause", `We paused this inbox (${i.pause_reason ?? "abuse checks"}). Write to abuse@${this.cfg.serviceDomain} to have it looked at.`);
    if (i.status === "paused") this.store.setInboxStatus(i.id, "active", null);
    return this.store.inbox(i.id)!;
  }

  /**
   * Owner settings for one inbox. hold_outgoing: each message waits for the
   * owner's OK. disclosure_line: whether the agent adds the visible "Sent by an
   * AI agent" line to the body. The disclosure HEADERS are required either way
   * (send() refuses mail without them); Mailpact makes the visible line a
   * SHOULD, the headers a MUST.
   */
  setInboxOptions(account: Account, id: string, input: { hold_outgoing?: unknown; disclosure_line?: unknown }): Inbox {
    const i = this.ownInbox(account, id);
    const o: { hold_outgoing?: boolean; disclosure_line?: boolean } = {};
    for (const k of ["hold_outgoing", "disclosure_line"] as const) {
      if (input[k] === undefined) continue;
      if (typeof input[k] !== "boolean") throw new ApiError(400, "invalid_setting", `${k} must be true or false`);
      o[k] = input[k] as boolean;
    }
    this.store.setInboxOptions(i.id, o);
    return this.store.inbox(i.id)!;
  }

  /** The owner approves a held message: it goes out now, through every normal check and limit. */
  async approveHeld(account: Account, inboxId: string, msgId: string): Promise<SendOutcome> {
    const inbox = this.ownInbox(account, inboxId);
    const m = this.store.message(inbox.id, msgId);
    const raw = this.store.messageRaw(inbox.id, msgId);
    if (!m || m.direction !== "held" || !raw) throw new ApiError(404, "not_found", "No such message waiting for approval");
    const out = await this.send(inbox, Buffer.from(raw), { from: inbox.address, to: m.recipients }, { approved: true });
    this.store.deleteMessage(inbox.id, msgId);
    return out;
  }

  /** The owner says no: the held message is deleted and never sent. */
  rejectHeld(account: Account, inboxId: string, msgId: string): void {
    const inbox = this.ownInbox(account, inboxId);
    const m = this.store.message(inbox.id, msgId);
    if (!m || m.direction !== "held") throw new ApiError(404, "not_found", "No such message waiting for approval");
    this.store.deleteMessage(inbox.id, msgId);
  }

  /** At most one "messages are waiting for you" email per account per day, and only if there is room in the mail budget. */
  private async notifyHeld(account: Account, inbox: Inbox): Promise<void> {
    if (!this.cfg.webOrigin) return;
    const day = utcDay(this.now());
    if (this.store.usage(`held-note:${account.id}`, day) > 0) return;
    this.store.addUsage(`held-note:${account.id}`, day);
    try {
      await this.sendSystemMail(
        account.owner_email,
        `Your agent ${inbox.address} is waiting for your OK`,
        `Hello,\n\nYour agent ${inbox.address} wrote an email, and you asked to approve each one before it goes out.\n\nOpen your ${this.cfg.serviceName} inbox to read it and send it or not:\n${this.cfg.webOrigin}/inbox\n\nWe send this reminder at most once a day.\n`,
      );
    } catch {
      // No room in today's service mail budget: the message still waits in the web inbox.
    }
  }

  // ---------------------------------------------------------------------------
  // Web inbox sign-in: a one-time link emailed to the owner, then a session cookie.

  /**
   * Email a sign-in link, if any account belongs to this email. The answer is
   * the same either way, so the form does not tell strangers who has an account.
   */
  async requestWebLogin(input: { email?: unknown }, rawIp: string): Promise<void> {
    if (!this.cfg.webOrigin) throw new ApiError(404, "not_found", "Not found");
    if (!isEmail(input.email)) throw new ApiError(400, "invalid_email", "Type the email address you gave when you signed up");
    const email = input.email.trim().toLowerCase();
    const day = utcDay(this.now());
    const L = this.cfg.limits;
    const net = `web-login-ip:${ipBucket(rawIp)}`;
    if (this.store.usage(net, day) >= L.webLoginsPerIpPerDay) throw new ApiError(429, "login_limit", "Too many sign-in requests from your network today. Try again tomorrow.");
    this.store.addUsage(net, day);
    if (!this.store.accountsOfOwner(email).some((a) => a.status === "active" || a.origin === "person")) return;
    if (this.store.usage(`web-login:${email}`, day) >= L.webLoginsPerEmailPerDay) return;
    // Its own daily budget, apart from sign-up mail; when it is used up we answer the same as always.
    if (L.webLoginMailsPerDay <= 0 || this.store.usage("web-login-mail", day) >= L.webLoginMailsPerDay || this.outsideBudgetLeft() < 1) return;
    this.store.addUsage(`web-login:${email}`, day);
    this.store.addUsage("web-login-mail", day);
    const token = randomBytes(32).toString("base64url");
    this.store.insertWebLogin(sha256(token), email, this.now());
    // Sent after we answer, so the answer takes as long whether or not the email has an account.
    this.background(
      this.sendSystemMail(
        email,
        `Sign in to ${this.cfg.serviceName}`,
        `Hello,\n\nUse this link to open your ${this.cfg.serviceName} inbox. It works once, for ${WEB_LOGIN_MINUTES} minutes:\n\n${this.cfg.webOrigin}/inbox/login#${token}\n\nIf you did not ask for it, you can ignore this email: nobody can sign in without the link.\n`,
        { ownBudget: true },
      ),
    );
  }

  private readonly pending = new Set<Promise<unknown>>();
  /** Work that finishes after the answer (errors are logged, never shown). */
  private background(p: Promise<unknown>): void {
    const q = p.catch((e) => console.log(`background task failed: ${(e as Error).message}`)).finally(() => this.pending.delete(q));
    this.pending.add(q);
  }
  /** Wait for background work (tests, shutdown). */
  async idle(): Promise<void> {
    while (this.pending.size) await Promise.all([...this.pending]);
  }

  /** Trade a sign-in link for a session. Returns the session secret (for a cookie). */
  finishWebLogin(token: unknown): { session: string; email: string; expires: number } {
    if (!this.cfg.webOrigin) throw new ApiError(404, "not_found", "Not found");
    const bad = new ApiError(400, "link_expired", "This sign-in link has expired or was already used. Ask for a new one.");
    if (typeof token !== "string" || token.length > 100) throw bad;
    const h = sha256(token);
    const l = this.store.webLogin(h);
    if (!l || this.now() - l.created_at > WEB_LOGIN_MINUTES * 60_000 || !this.store.useWebLogin(h)) throw bad;
    const session = randomBytes(32).toString("base64url");
    const expires = this.now() + this.cfg.limits.webSessionDays * 86_400_000;
    this.store.insertWebSession(sha256(session), l.email, this.now(), expires);
    // The link proved the owner reads this email, which is what the 6-digit code proves.
    for (const a of this.store.accountsOfOwner(l.email)) if (a.origin === "person" && a.status === "pending") this.store.setAccountStatus(a.id, "active");
    return { session, email: l.email, expires };
  }

  /** The owner email of a live session. */
  webSessionEmail(session: string): string | undefined {
    if (!session || session.length > 100) return undefined;
    return this.store.webSession(sha256(session), this.now());
  }

  endWebSession(session: string): void {
    if (session) this.store.deleteWebSession(sha256(session));
  }

  /** The account of an inbox, if this owner email may manage it from the web inbox. */
  webAccountFor(email: string, inboxId: string): Account {
    const i = this.store.inbox(inboxId);
    const a = i && i.status !== "deleted" ? this.store.account(i.account_id) : undefined;
    if (!a || a.owner_email !== email || a.status === "suspended" || a.id === SYSTEM_ACCOUNT) throw new ApiError(404, "not_found", "No such inbox");
    if (this.awaitingOwner(a)) throw new ApiError(403, "awaiting_owner", "Confirm this agent first, with the link we emailed you when it signed up.");
    return a;
  }

  // ---------------------------------------------------------------------------
  // Sending

  /** The agent sends a complete message (POST /v0/messages). Each recipient counts once against the daily limit. */
  async send(inbox: Inbox, raw: Buffer, envelope: { from?: unknown; to?: unknown }, opts: { approved?: boolean } = {}): Promise<SendOutcome> {
    const account = this.store.account(inbox.account_id)!;
    if (account.status === "suspended") throw new ApiError(403, "suspended", "This account is suspended");
    if (inbox.status !== "active") throw new ApiError(403, "inbox_paused", `This inbox cannot send right now: ${inbox.pause_reason ?? inbox.status}. Contact abuse@${this.cfg.serviceDomain}.`);
    if (raw.length > this.cfg.limits.maxMessageBytes) throw new ApiError(413, "too_large", `Messages can be at most ${this.cfg.limits.maxMessageBytes} bytes`);
    if (typeof envelope.from !== "string" || !sameAddress(envelope.from, inbox.address)) throw new ApiError(403, "wrong_sender", `This token can only send as ${inbox.address}`);
    if (!Array.isArray(envelope.to) || envelope.to.length === 0 || !envelope.to.every(isEmail)) throw new ApiError(400, "invalid_recipients", "to must be a list of email addresses");
    const rcpts = [...new Set((envelope.to as string[]).map((a) => a.toLowerCase()))];
    if (rcpts.length > this.cfg.limits.maxRecipientsPerMessage)
      throw new ApiError(400, "too_many_recipients", `At most ${this.cfg.limits.maxRecipientsPerMessage} recipients per message`);

    if (this.claimExpired(account)) throw new ApiError(403, "claim_expired", `Nobody confirmed this agent within ${this.cfg.limits.agentClaimHours} hours, so its inbox stopped. ${account.owner_email} can still open the link in their email to confirm it.`);
    if (this.awaitingOwner(account) && rcpts.some((r) => r !== account.owner_email))
      throw new ApiError(403, "awaiting_owner", `Until ${account.owner_email} confirms this agent (we emailed them a link), it can only send mail to them.`, { owner_email: account.owner_email });

    const msg = parseMessage(raw);
    if (!msg.from || !sameAddress(msg.from.address, inbox.address)) throw new ApiError(403, "wrong_sender", `The From header must be ${inbox.address}`);
    if (!msg.disclosure.isAgent || msg.disclosure.version === undefined)
      throw new ApiError(400, "not_disclosed", "Every message must disclose that an AI agent sent it (Agent-of and Mailpact-Version headers). The Mailpact library and MCP server add them for you.");
    if (!msg.disclosure.agentOf.some((a) => sameAddress(a.address, account.owner_email)))
      throw new ApiError(400, "owner_not_disclosed", `Agent-of must include the account owner, ${account.owner_email}: the person responsible for this agent`);
    if (!msg.messageId) throw new ApiError(400, "no_message_id", "The message needs a Message-ID header");
    if (msg.headers.some((h) => h.name.toLowerCase() === "bcc")) throw new ApiError(400, "bcc_header", "Remove the Bcc header; put hidden recipients only in the envelope");

    const reasons: Record<string, string> = {};
    const allowed: string[] = [];
    for (const r of rcpts) {
      if (this.store.isSuppressed(inbox.id, r)) reasons[r] = "this person asked this agent to stop (STOP)";
      else allowed.push(r);
    }

    const day = utcDay(this.now());
    const u = this.usage(inbox);
    if (allowed.length && (u.sent + allowed.length > u.limit || u.account_sent + allowed.length > u.account_limit)) {
      const which = u.sent + allowed.length > u.limit ? `this inbox's ${u.limit}` : `this account's ${u.account_limit}`;
      throw new ApiError(429, "daily_limit", `Sending this would go over ${which} messages per day (each recipient counts once). Limits reset at midnight UTC.`, {
        resets_at: u.resets_at,
        sent_today: u.sent,
        limit: u.limit,
      });
    }

    // The owner asked to see each message first: keep it (unsigned) until they say yes or no.
    if (inbox.hold_outgoing && !opts.approved && allowed.length) {
      this.checkStorage(inbox, raw.length);
      const id = newId("msg");
      this.store.insertMessage(
        {
          id,
          inbox_id: inbox.id,
          direction: "held",
          from_addr: inbox.address,
          subject: msg.subject ?? null,
          date: msg.date ?? null,
          size: raw.length,
          seen: false,
          created_at: this.now(),
          message_id: msg.messageId,
          conformance: msg.conformance,
          recipients: allowed,
        },
        raw,
      );
      await this.notifyHeld(account, inbox);
      return { id, held: allowed, accepted: [], rejected: Object.keys(reasons), reasons };
    }

    const signed = await this.dkimSignFor(inbox.domain, raw, dkimHeadersToSign(msg.headers));
    const local: string[] = [];
    const remote: string[] = [];
    for (const r of allowed) (this.store.inboxByAddress(r) || this.isHostedDomain(r) ? local : remote).push(r);
    const accepted: string[] = [];
    const rejected: string[] = Object.keys(reasons);
    const messageIds: Record<string, string> = {};

    const outsideCap = this.cfg.limits.outsideSendsPerDay;
    if (remote.length && outsideCap > 0 && this.transport.kind !== "none") {
      const outsideSent = this.store.usage("send-outside", day);
      if (outsideSent + remote.length > outsideCap)
        throw new ApiError(429, "service_daily_limit", `This service can send only ${outsideCap} messages a day to outside addresses, for everyone together, and today's are used up. Mail to addresses on this service still works. Limits reset at midnight UTC.`, {
          resets_at: nextReset(this.now()),
        });
    }
    if (remote.length && this.transport.kind !== "none" && this.outsideBudgetLeft() < remote.length)
      throw new ApiError(429, "service_monthly_limit", `This service has used its ${this.cfg.limits.outsideSendsPer30Days} messages to outside addresses for the last 30 days, for everyone together. Mail to addresses on this service still works. Try again in a day or two.`);
    this.checkStorage(inbox, signed.length);

    if (local.length) {
      const res = await this.receive(signed, { ip: "127.0.0.1", helo: this.cfg.mailHost, mailFrom: inbox.address, rcpts: local });
      for (const r of local) {
        if (res.delivered.includes(r)) accepted.push(r);
        else {
          rejected.push(r);
          reasons[r] = res.refused[r] ?? "not delivered";
        }
      }
    }
    if (remote.length) {
      try {
        const res = await this.transport.deliver(signed, inbox.address, remote);
        Object.assign(messageIds, res.messageIds ?? {});
        if (res.accepted.length) this.store.addUsage("send-outside", day, res.accepted.length);
        // For the status page. On the free plan a refusal can just mean "not a verified address", so only count real errors there.
        if (res.accepted.length) this.store.addUsage("outside-ok", hourKey(this.now()), res.accepted.length);
        accepted.push(...res.accepted.map((a) => a.toLowerCase()));
        for (const r of res.rejected) {
          rejected.push(r.toLowerCase());
          reasons[r.toLowerCase()] =
            this.transport.kind === "none"
              ? "this service does not send to outside addresses yet"
              : this.transport.kind === "cloudflare"
                ? "this free deployment can only send to addresses the operator has verified in Cloudflare"
                : "refused by the receiving server";
        }
      } catch (e) {
        this.store.addUsage("outside-fail", hourKey(this.now()), 1);
        for (const r of remote) {
          rejected.push(r);
          reasons[r] = `delivery failed: ${(e as Error).message}`;
        }
      }
    }

    if (accepted.length) {
      this.store.addUsage(`send:${inbox.id}`, day, accepted.length);
      this.store.addUsage(`send-acct:${account.id}`, day, accepted.length);
    }
    const bad = rejected.filter((r) => !this.store.isSuppressed(inbox.id, r)).length;
    if (bad && this.store.addUsage(`reject:${inbox.id}`, day, bad) >= this.cfg.limits.rejectsBeforePause)
      this.pause(inbox, "too many rejected recipients today (possible spam or a bad address list)");

    const id = newId("msg");
    this.store.insertMessage(
      {
        id,
        inbox_id: inbox.id,
        direction: "out",
        from_addr: inbox.address,
        subject: msg.subject ?? null,
        date: msg.date ?? null,
        size: signed.length,
        seen: true,
        created_at: this.now(),
        message_id: msg.messageId,
        conformance: msg.conformance,
        recipients: rcpts,
      },
      signed,
    );
    return { id, accepted, rejected, reasons, ...(Object.keys(messageIds).length ? { messageIds } : {}) };
  }

  private isHostedDomain(address: string): boolean {
    const d = this.store.domain(address.split("@")[1] ?? "");
    return !!d && (d.status === "verified" || d.account_id === null);
  }

  private async dkimSignFor(domainName: string, raw: Buffer, headerList: string[]): Promise<Buffer> {
    const d = this.store.domain(domainName);
    if (!d) throw new Error(`No DKIM key for ${domainName}`);
    const replaced = new Set((this.transport.replacesHeaders ?? []).map((h) => h.toLowerCase()));
    const res = await dkimSign(raw, {
      canonicalization: "relaxed/relaxed",
      headerList: headerList.filter((h) => !replaced.has(h.toLowerCase())),
      signatureData: [{ signingDomain: d.name, selector: d.dkim_selector, privateKey: d.dkim_private_pem }],
    });
    if (res.errors.length || !res.signatures) throw new Error(`DKIM signing failed for ${domainName}`);
    return Buffer.concat([Buffer.from(res.signatures, "latin1"), raw]);
  }

  /** Mail the service itself sends (confirmation codes). Not agent mail, so no Mailpact headers. */
  private async sendSystemMail(to: string, subject: string, text: string, opts: { ownBudget?: boolean } = {}): Promise<boolean> {
    // Mail with its own daily cap (sign-in links) skips the shared sign-up mail budget, but never the 30-day money cap.
    if (opts.ownBudget) {
      if (this.outsideBudgetLeft() < 1) throw new ApiError(429, "service_busy", "This service can't send mail right now. Please try again tomorrow.");
    } else this.checkSystemMailBudget();
    const ok = await this.deliverServiceMail(to, subject, text);
    if (!opts.ownBudget) this.store.addUsage("system-mail", utcDay(this.now()), 1);
    return ok;
  }

  /** Build, DKIM-sign and send one message from noreply@ (no limit checks here). */
  private async deliverServiceMail(to: string, subject: string, text: string): Promise<boolean> {
    const from = `noreply@${this.cfg.serviceDomain}`;
    const raw = Buffer.from(
      [
        `From: ${this.cfg.serviceName} <${from}>`,
        `To: <${to}>`,
        `Subject: ${subject}`,
        `Date: ${new Date(this.now()).toUTCString().replace("GMT", "+0000")}`,
        `Message-ID: <${newId("sys")}@${this.cfg.serviceDomain}>`,
        "Auto-Submitted: auto-generated",
        "MIME-Version: 1.0",
        "Content-Type: text/plain; charset=utf-8",
        "Content-Transfer-Encoding: 8bit",
        "",
        text.replace(/\r?\n/g, "\r\n"),
      ].join("\r\n"),
      "utf8",
    );
    const signed = await this.dkimSignFor(this.cfg.serviceDomain, raw, ["From", "To", "Subject", "Date", "Message-ID"]);
    const res = await this.transport.deliver(signed, from, [to]);
    this.store.addUsage("send-outside", utcDay(this.now()), 1);
    this.store.addUsage(res.accepted.length ? "outside-ok" : "outside-fail", hourKey(this.now()), 1);
    return res.accepted.length > 0;
  }

  /** Messages to outside addresses still allowed in the current 30 days (Infinity when uncapped). */
  outsideBudgetLeft(): number {
    const cap = this.cfg.limits.outsideSendsPer30Days;
    if (cap <= 0) return Infinity;
    return cap - this.store.usageSince("send-outside", utcDayMinus(this.now(), 29));
  }

  /** Refuse (before doing anything) when service mail such as a confirmation code could not be sent. */
  private checkSystemMailBudget(): void {
    const cap = this.cfg.limits.systemMailsPerDay;
    if ((cap > 0 && this.store.usage("system-mail", utcDay(this.now())) >= cap) || this.outsideBudgetLeft() < 1)
      throw new ApiError(429, "service_busy", "This service has sent all the sign-up mail it can for now. Please try again tomorrow.", { resets_at: nextReset(this.now()) });
  }

  /** Refuse to store more mail for an inbox, or for the service, past the storage caps. */
  private checkStorage(inbox: Inbox, size: number): void {
    const L = this.cfg.limits;
    if (L.maxStoredBytesPerInbox > 0 && this.store.storedBytes(inbox.id) + size > L.maxStoredBytesPerInbox)
      throw new ApiError(507, "inbox_full", "This inbox is full. Delete old messages (DELETE /v0/messages/{id}) to make room.");
    if (L.maxStoredBytes > 0 && this.store.storedBytes() + size > L.maxStoredBytes)
      throw new ApiError(507, "service_full", "This service's storage is full right now. Please try again later.");
  }

  /**
   * Once a day: delete mail older than retentionDays, and old daily counters.
   * Called on requests, so it needs no timer.
   */
  maintain(): void {
    const today = utcDay(this.now());
    if (this.store.setting("last-cleanup", () => "") === today) return;
    this.store.db.prepare("INSERT INTO settings (key, value) VALUES ('last-cleanup', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(today);
    const days = this.cfg.limits.retentionDays;
    // Counters are kept 40 days: the 30-day sending cap needs the last 30.
    this.store.purgeOlderThan(days > 0 ? this.now() - days * 86_400_000 : 0, utcDayMinus(this.now(), 40));
    this.store.purgeWebAuth(this.now(), WEB_LOGIN_MINUTES * 60_000);
  }

  // ---------------------------------------------------------------------------
  // Receiving

  /** Can this recipient take mail from this sender right now? Returns an SMTP-style refusal or null. */
  checkRecipient(rcpt: string, mailFrom: string, size = 0): { code: number; message: string } | null {
    const inbox = this.store.inboxByAddress(rcpt);
    if (!inbox || inbox.status === "deleted") return { code: 550, message: "No such mailbox here" };
    const owner = this.store.account(inbox.account_id);
    if (!owner || owner.status === "suspended" || this.claimExpired(owner)) return { code: 550, message: "This mailbox is not active" };
    const day = utcDay(this.now());
    const L = this.cfg.limits;
    if (L.receivesPerDay > 0 && this.store.usage("recv-all", day) >= L.receivesPerDay) return { code: 452, message: "This service has received too much mail today; try tomorrow" };
    if (L.maxStoredBytes > 0 && this.store.storedBytes() + size > L.maxStoredBytes) return { code: 452, message: "This service's storage is full; try later" };
    if (L.maxStoredBytesPerInbox > 0 && this.store.storedBytes(inbox.id) + size > L.maxStoredBytesPerInbox) return { code: 452, message: "This mailbox is full; try later" };
    if (this.store.usage(`recv:${inbox.id}`, day) >= this.cfg.limits.receivesPerInboxPerDay) return { code: 452, message: "This mailbox has received too much mail today; try tomorrow" };
    if (mailFrom && this.store.usage(`recv:${inbox.id}:${mailFrom.toLowerCase()}`, day) >= this.cfg.limits.receivesPerSenderPerDay)
      return { code: 452, message: "You have sent this mailbox too much mail today; try tomorrow" };
    return null;
  }

  /**
   * Accept a message for one or more local inboxes: remove any forged
   * Authentication-Results claiming to be ours, check DKIM/SPF/DMARC, add our
   * own Authentication-Results, store it, and honour STOP requests.
   */
  async receive(raw: Buffer, ctx: ReceiveContext): Promise<{ delivered: string[]; refused: Record<string, string> }> {
    const refused: Record<string, string> = {};
    if (raw.length > this.cfg.limits.maxMessageBytes) {
      for (const r of ctx.rcpts) refused[r] = "message too large";
      return { delivered: [], refused };
    }
    // Cheap checks first: mail for nobody (or for full inboxes) is refused before
    // the costly DKIM/SPF/DMARC work and DNS lookups.
    const precheck = ctx.rcpts.map((r) => [r, this.checkRecipient(r, ctx.mailFrom, raw.length)] as const);
    if (precheck.every(([, refusal]) => refusal)) {
      for (const [r, refusal] of precheck) refused[r] = refusal!.message;
      return { delivered: [], refused };
    }
    const authservId = this.cfg.mailHost.toLowerCase();
    const cleaned = stripHeaders(raw, (name, value) => {
      if (name.toLowerCase() !== "authentication-results") return false;
      const id = value.replace(/\([^)]*\)/g, " ").trim().split(/[\s;]+/)[0]?.toLowerCase();
      return id === authservId;
    });
    const auth = await authenticate(cleaned, {
      ip: ctx.ip,
      helo: ctx.helo,
      sender: ctx.mailFrom,
      mta: this.cfg.mailHost,
      resolver: this.resolver as never,
      disableBimi: true,
    });
    const stored = Buffer.concat([Buffer.from(auth.headers, "latin1"), cleaned]);
    const msg = parseMessage(stored);
    const fromAddr = msg.from?.address ?? null;
    const stop = !!fromAddr && (isStopRequest(msg.text) || (inspectUnverifiedIntent(msg) as { type?: unknown } | undefined)?.type === "mailpact.stop" || this.intentIsStop(msg));

    const day = utcDay(this.now());
    const delivered: string[] = [];
    for (const rcpt of ctx.rcpts) {
      const refusal = this.checkRecipient(rcpt, ctx.mailFrom, stored.length);
      if (refusal) {
        refused[rcpt] = refusal.message;
        continue;
      }
      const inbox = this.store.inboxByAddress(rcpt)!;
      const msgId = newId("msg");
      this.store.insertMessage(
        {
          id: msgId,
          inbox_id: inbox.id,
          direction: "in",
          from_addr: fromAddr,
          subject: msg.subject ?? null,
          date: msg.date ?? null,
          size: stored.length,
          seen: false,
          created_at: this.now(),
          message_id: msg.messageId ?? null,
          conformance: msg.conformance,
          recipients: [rcpt],
        },
        stored,
      );
      this.store.addUsage(`recv:${inbox.id}`, day);
      this.store.addUsage("recv-all", day);
      if (ctx.mailFrom) this.store.addUsage(`recv:${inbox.id}:${ctx.mailFrom.toLowerCase()}`, day);
      if (stop && fromAddr) this.store.suppress(inbox.id, fromAddr, "replied STOP", this.now());
      this.queueWebhook(inbox, "message.received", {
        message: {
          id: msgId,
          ...(fromAddr ? { from: fromAddr } : {}),
          ...(msg.subject !== undefined ? { subject: msg.subject.slice(0, 300) } : {}),
          size: stored.length,
          received_at: new Date(this.now()).toISOString(),
          mailpact: msg.conformance,
        },
      });
      delivered.push(rcpt);
    }
    return { delivered, refused };
  }

  private intentIsStop(msg: ReturnType<typeof parseMessage>): boolean {
    const j = inspectUnverifiedIntent(msg) as { "@graph"?: { type?: unknown }[] } | undefined;
    return Array.isArray(j?.["@graph"]) && j["@graph"].some((n) => n?.type === "mailpact.stop");
  }

  // ---------------------------------------------------------------------------
  // Mailpact discovery documents

  /** The /.well-known/mailpact.json policy for a domain this service hosts. */
  policy(domainName: string): MailpactPolicy | undefined {
    const d = this.store.domain(domainName);
    if (!d || (d.status !== "verified" && d.account_id !== null)) return undefined;
    const addresses: Record<string, string[]> = {};
    for (const i of this.store.listedInboxesOnDomain(d.name)) if (i.accepts.length) addresses[i.address] = i.accepts;
    return {
      mailpact: "0.1",
      accepts_agent_mail: true,
      addresses,
      default: "human",
      rate_limit: { per_sender_per_day: this.cfg.limits.receivesPerSenderPerDay },
      keys: keysUrl(this.cfg, d.name),
      abuse_contact: `abuse@${this.cfg.serviceDomain}`,
    };
  }

  keys(domainName: string): object | undefined {
    if (!this.policy(domainName)) return undefined;
    return buildKeysFile(this.store.signingKeysOnDomain(domainName) as Parameters<typeof buildKeysFile>[0]);
  }

  // ---------------------------------------------------------------------------
  // Abuse

  report(input: { address?: unknown; reason?: unknown; reporter?: unknown; message_id?: unknown }, rawIp: string): { id: string } {
    const ip = ipBucket(rawIp);
    if (!isEmail(input.address)) throw new ApiError(400, "invalid_address", "address must be the agent address you are reporting");
    if (typeof input.reason !== "string" || input.reason.trim().length < 3) throw new ApiError(400, "invalid_reason", "Say briefly what happened");
    const day = utcDay(this.now());
    if (this.store.addUsage(`report-ip:${ip}`, day) > 20) throw new ApiError(429, "report_limit", "Too many reports from this network today");
    const messageId = typeof input.message_id === "string" ? input.message_id.slice(0, 300) : null;
    const inbox = this.store.inboxByAddress(input.address);
    const reporter = isEmail(input.reporter) ? input.reporter.toLowerCase() : `ip:${ip}`;
    const id = newId("rpt");
    this.store.insertReport({ id, inbox_id: inbox?.id ?? null, address: input.address.toLowerCase(), reporter, reason: input.reason.slice(0, 2000), message_id: messageId, reporter_ip: ip, created_at: this.now() });
    if (inbox && inbox.status === "active" && this.store.distinctReporters(inbox.id) >= this.cfg.limits.reportsBeforePause)
      this.pause(inbox, "several abuse reports; paused until an operator reviews it");
    return { id };
  }

  // Operator actions (CLI) ----------------------------------------------------
  suspendAccount(id: string): void {
    this.store.setAccountStatus(id, "suspended");
  }
  resumeInbox(address: string): void {
    const i = this.store.inboxByAddress(address);
    if (!i) throw new Error(`No inbox ${address}`);
    this.store.setInboxStatus(i.id, "active", null);
  }
  /** New token for any inbox (the operator uses this for abuse@ and postmaster@). */
  operatorToken(address: string): string {
    const i = this.store.inboxByAddress(address);
    if (!i) throw new Error(`No inbox ${address}`);
    const token = newSecret("mps_inbox");
    this.store.setInboxToken(i.id, sha256(token));
    return token;
  }
  activateAccount(id: string): void {
    this.store.setAccountStatus(id, "active");
  }

  // ---------------------------------------------------------------------------
  // Webhooks (see webhooks.ts)

  /** Called with the time the next webhook delivery is due, so the host can wake up then (a Durable Object alarm, or a timer on Node). */
  onWebhookDue?: (at: number) => void;

  private webhookOwnHosts(): string[] {
    const hosts = [this.cfg.serviceDomain, this.cfg.mailHost, new URL(this.cfg.publicBaseUrl).hostname];
    if (this.cfg.statusHost) hosts.push(this.cfg.statusHost);
    return [...new Set(hosts.map((h) => h.toLowerCase()))];
  }

  webhookView(inbox: Inbox) {
    const w = this.store.webhook(inbox.id);
    if (!w) return { webhook: null };
    return {
      webhook: {
        url: w.url,
        status: w.status,
        ...(w.disabled_reason ? { disabled_reason: w.disabled_reason } : {}),
        events: ["message.received"],
        failures_in_a_row: w.failures,
        last_attempt_at: w.last_attempt_at ? new Date(w.last_attempt_at).toISOString() : null,
        last_result: w.last_result,
        waiting: this.store.pendingDeliveries(inbox.id),
        created_at: new Date(w.created_at).toISOString(),
      },
    };
  }

  /** Set the inbox's webhook address. Returns the signing secret, shown only now. */
  async setWebhook(inbox: Inbox, url: unknown): Promise<{ url: string; secret: string }> {
    const u = checkWebhookUrl(url, this.webhookOwnHosts());
    await checkWebhookHost(u.hostname, this.resolver);
    const secret = newWebhookSecret();
    this.store.setWebhook(inbox.id, u.toString(), secret, this.now());
    return { url: u.toString(), secret };
  }

  deleteWebhook(inbox: Inbox): boolean {
    return this.store.deleteWebhook(inbox.id);
  }

  /** Queue one event for the inbox's webhook, if it has an active one. */
  private queueWebhook(inbox: Inbox, type: string, data: Record<string, unknown>): boolean {
    const w = this.store.webhook(inbox.id);
    if (!w || w.status !== "active") return false;
    if (this.store.pendingDeliveries(inbox.id) >= this.cfg.limits.webhookPendingPerInbox) {
      this.store.addUsage("webhook-dropped", utcDay(this.now()));
      return false;
    }
    const id = newId("evt");
    const payload = JSON.stringify({ type, timestamp: new Date(this.now()).toISOString(), data: { inbox_id: inbox.id, address: inbox.address, ...data } });
    this.store.queueDelivery({ id, inbox_id: inbox.id, payload, attempts: 0, next_at: this.now(), created_at: this.now() });
    this.onWebhookDue?.(this.now());
    return true;
  }

  /** Send a test event (POST .../webhook/test). */
  testWebhook(inbox: Inbox): { queued: boolean } {
    const w = this.store.webhook(inbox.id);
    if (!w) throw new ApiError(404, "no_webhook", "This inbox has no webhook. Set one first.");
    if (w.status !== "active") throw new ApiError(409, "webhook_disabled", `This webhook is switched off (${w.disabled_reason ?? "disabled"}). Set the address again to switch it back on.`);
    if (this.store.addUsage(`webhook-test:${inbox.id}`, utcDay(this.now())) > this.cfg.limits.webhookTestsPerInboxPerDay)
      throw new ApiError(429, "test_limit", `At most ${this.cfg.limits.webhookTestsPerInboxPerDay} test events per inbox per day. Limits reset at midnight UTC.`, { resets_at: nextReset(this.now()) });
    return { queued: this.queueWebhook(inbox, "webhook.test", { note: "This is a test event. If you can read it, your webhook works." }) };
  }

  /**
   * Deliver the webhook events that are due (called by the alarm or timer).
   * Returns when the next one is due, if any.
   */
  async deliverWebhooks(fetchFn: typeof fetch = fetch, batch = 12): Promise<number | undefined> {
    const L = this.cfg.limits;
    // Each host is looked up once per round (keeps a round well under the Worker's subrequest limit).
    const hostChecks = new Map<string, Promise<void>>();
    for (const d of this.store.dueDeliveries(this.now(), batch)) {
      const w = this.store.webhook(d.inbox_id);
      const inbox = this.store.inbox(d.inbox_id);
      if (!w || w.status !== "active" || !inbox || inbox.status === "deleted") {
        this.store.removeDelivery(d.id);
        continue;
      }
      const day = utcDay(this.now());
      if (L.webhookAttemptsPerDay > 0 && this.store.usage("webhook-attempts", day) >= L.webhookAttemptsPerDay) {
        // Service-wide cap reached: everything waits until tomorrow.
        const tomorrow = Date.parse(nextReset(this.now()));
        for (const x of this.store.dueDeliveries(this.now(), 10_000)) this.store.retryDelivery(x.id, x.attempts, tomorrow);
        break;
      }
      if (this.store.usage(`webhook-attempts:${d.inbox_id}`, day) >= L.webhookAttemptsPerInboxPerDay) {
        // This inbox used its share today: its events wait until tomorrow.
        this.store.retryDelivery(d.id, d.attempts, Date.parse(nextReset(this.now())));
        continue;
      }
      this.store.addUsage("webhook-attempts", day);
      this.store.addUsage(`webhook-attempts:${d.inbox_id}`, day);
      const result = await this.callWebhook(w.url, w.secret, d.id, d.payload, fetchFn, hostChecks);
      const at = this.now();
      this.store.webhookResult(w.inbox_id, result.ok, result.detail, at);
      if (result.ok) {
        this.store.removeDelivery(d.id);
        continue;
      }
      this.store.addUsage("webhook-failed", day);
      const attempts = d.attempts + 1;
      if (attempts >= MAX_ATTEMPTS) {
        this.store.removeDelivery(d.id);
        this.store.addUsage("webhook-gave-up", day);
      } else this.store.retryDelivery(d.id, attempts, at + retryDelay(attempts));
      if ((this.store.webhook(w.inbox_id)?.failures ?? 0) >= DISABLE_AFTER_FAILURES)
        this.store.disableWebhook(w.inbox_id, `switched off after ${DISABLE_AFTER_FAILURES} failed calls in a row (last: ${result.detail})`);
    }
    return this.store.nextDeliveryAt();
  }

  private async callWebhook(url: string, secret: string, id: string, body: string, fetchFn: typeof fetch, hostChecks: Map<string, Promise<void>>): Promise<{ ok: boolean; detail: string }> {
    try {
      // Look the host up again each round: its DNS may have changed since it was saved.
      const host = new URL(url).hostname;
      if (!hostChecks.has(host)) hostChecks.set(host, checkWebhookHost(host, this.resolver));
      await hostChecks.get(host);
    } catch (e) {
      return { ok: false, detail: (e as Error).message };
    }
    const ts = Math.floor(this.now() / 1000);
    try {
      const res = await fetchFn(url, {
        method: "POST",
        redirect: "manual",
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: {
          "content-type": "application/json",
          "user-agent": `${this.cfg.serviceName.replace(/[^\w.-]/g, "")}-Webhooks/1`,
          "webhook-id": id,
          "webhook-timestamp": String(ts),
          "webhook-signature": signWebhook(secret, id, ts, body),
        },
        body,
      });
      // The answer itself is not needed.
      await res.body?.cancel().catch(() => {});
      if (res.status >= 200 && res.status < 300) return { ok: true, detail: `ok ${res.status}` };
      return { ok: false, detail: res.status >= 300 && res.status < 400 ? `redirect ${res.status} (not followed)` : `http ${res.status}` };
    } catch (e) {
      const name = (e as Error).name;
      return { ok: false, detail: name === "TimeoutError" || name === "AbortError" ? "timeout" : "could not connect" };
    }
  }

  // ---------------------------------------------------------------------------
  // Operator mail, status checks and the usage report

  /**
   * Mail to the operator (alerts, usage reports). Its own small daily cap, so
   * sign-ups using up the service-mail cap can't silence an alert.
   */
  async sendOperatorMail(subject: string, text: string): Promise<boolean> {
    const to = this.cfg.operatorEmail;
    if (!to || this.transport.kind === "none") return false;
    const day = utcDay(this.now());
    if (this.store.usage("operator-mail", day) >= this.cfg.limits.operatorMailsPerDay) return false;
    this.store.addUsage("operator-mail", day);
    try {
      return await this.deliverServiceMail(to, subject, text);
    } catch (e) {
      console.error(`Operator mail failed: ${(e as Error).message}`);
      return false;
    }
  }

  private putSetting(key: string, value: string): void {
    this.store.db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(key, value);
  }

  private getSetting(key: string): string | undefined {
    const r = this.store.db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value?: unknown } | undefined;
    return typeof r?.value === "string" ? r.value : undefined;
  }

  /** Is mail to outside addresses working right now, as far as we can tell? */
  private sendingCheck(): CheckResult {
    const now = this.now();
    const hours = [hourKey(now), hourKey(now - 3_600_000)];
    const fails = hours.reduce((n, h) => n + this.store.usage("outside-fail", h), 0);
    const oks = hours.reduce((n, h) => n + this.store.usage("outside-ok", h), 0);
    if (this.transport.kind === "none") return { state: "degraded", detail: "Sending to outside addresses is turned off on this service." };
    if (fails >= 3 && oks === 0) return { state: "down", detail: "Recent messages to outside addresses failed." };
    if (this.outsideBudgetLeft() < 1) return { state: "degraded", detail: "Monthly limit for mail to outside addresses reached. Mail between agents on this service still works." };
    const cap = this.cfg.limits.outsideSendsPerDay;
    if (cap > 0 && this.store.usage("send-outside", utcDay(now)) >= cap)
      return { state: "degraded", detail: "Today's limit for mail to outside addresses is used up. It resets at midnight UTC." };
    return { state: "ok" };
  }

  /**
   * One round of checks (every few minutes, from the Worker's cron). Keeps
   * daily uptime counts, emails the operator when something goes down or comes
   * back, and sends the daily usage report.
   */
  async runChecks(external: Partial<Record<ComponentId, CheckResult>> = {}): Promise<StatusView> {
    this.maintain();
    const now = this.now();
    const day = utcDay(now);
    const results: Record<ComponentId, CheckResult> = { api: { state: "ok" }, website: external.website ?? { state: "ok" }, sending: this.sendingCheck(), ...external };
    const alerts: string[] = [];
    for (const c of COMPONENTS) {
      const r = results[c.id];
      // The website is checked by the Worker (it passes the result in); nothing to record without it.
      if (c.id === "website" && !external.website) continue;
      this.store.addUsage(`checks:${c.id}`, day);
      if (r.state !== "down") this.store.addUsage(`up:${c.id}`, day);
      const prev = parseState(this.getSetting(`status:${c.id}`));
      const bad = r.state === "down" ? prev.bad + 1 : 0;
      // "Down" only after two failed checks in a row, so one hiccup doesn't page anyone.
      const shown: State = r.state === "down" ? (bad >= 2 ? "down" : prev.shown === "down" ? "down" : "ok") : r.state;
      const since = shown === prev.shown && prev.checked ? prev.since : now;
      this.putSetting(`status:${c.id}`, JSON.stringify({ shown, since, bad, detail: r.detail ?? null, checked: now }));
      if (shown !== prev.shown && prev.checked) {
        if (shown === "down") alerts.push(`DOWN: ${c.name}. ${r.detail ?? ""}`.trim());
        else if (shown === "degraded") alerts.push(`Limited: ${c.name}. ${r.detail ?? ""}`.trim());
        else alerts.push(`Back to normal: ${c.name} (was ${prev.shown} for ${minutes(now - prev.since)}).`);
      }
    }
    if (alerts.length) {
      const subject = alerts.some((a) => a.startsWith("DOWN")) ? `${this.cfg.serviceName}: something is down` : `${this.cfg.serviceName} status changed`;
      await this.sendOperatorMail(subject, `${alerts.join("\n")}\n\nStatus page: ${this.statusPageUrl()}\n\nThis is an automatic check that runs every few minutes.`);
    }
    if (this.cfg.dailyUsageEmail && new Date(now).getUTCHours() >= 12 && this.getSetting("usage-mail-day") !== day) {
      this.putSetting("usage-mail-day", day);
      await this.emailUsageReport();
    }
    return this.statusView();
  }

  statusPageUrl(): string {
    return this.cfg.statusHost ? `https://${this.cfg.statusHost}/` : `${this.cfg.publicBaseUrl}/status`;
  }

  /** What the public status page shows. No private numbers. */
  statusView(days = 30): StatusView {
    const now = this.now();
    const components = COMPONENTS.filter((c) => c.id !== "website" || this.cfg.siteUrl || this.getSetting("status:website")).map((c) => {
      const s = parseState(this.getSetting(`status:${c.id}`));
      const history: { day: string; uptime: number | null }[] = [];
      let up = 0;
      let all = 0;
      for (let i = days - 1; i >= 0; i--) {
        const d = utcDayMinus(now, i);
        const n = this.store.usage(`checks:${c.id}`, d);
        const u = this.store.usage(`up:${c.id}`, d);
        up += u;
        all += n;
        history.push({ day: d, uptime: n ? Math.round((u / n) * 10000) / 100 : null });
      }
      return {
        id: c.id,
        name: c.name,
        status: s.checked ? (s.shown === "ok" ? "operational" : s.shown) : "unknown",
        ...(s.detail && s.shown !== "ok" ? { detail: s.detail } : {}),
        since: s.checked ? new Date(s.since).toISOString() : null,
        checked_at: s.checked ? new Date(s.checked).toISOString() : null,
        uptime_percent: all ? Math.round((up / all) * 10000) / 100 : null,
        history,
      };
    });
    const worst = components.some((c) => c.status === "down") ? "down" : components.some((c) => c.status === "degraded") ? "degraded" : components.every((c) => c.status === "unknown") ? "unknown" : "operational";
    return { service: this.cfg.serviceName, status: worst, updated_at: new Date(now).toISOString(), components };
  }

  /** Everything the operator wants to know, in one place (GET /v0/admin/usage). No message contents, no owner emails. */
  usageReport() {
    const now = this.now();
    const day = utcDay(now);
    const L = this.cfg.limits;
    const cap = (used: number, limit: number) => ({ used, limit: limit > 0 ? limit : null, percent: limit > 0 ? Math.round((used / limit) * 1000) / 10 : null });
    const st = this.store.stats(now - 86_400_000, now - 7 * 86_400_000);
    const recentReports = (this.store.reports() as Record<string, unknown>[]).slice(0, 5).map((r) => ({
      address: r.address,
      reason: String(r.reason ?? "").slice(0, 200),
      at: new Date(Number(r.created_at)).toISOString(),
    }));
    return {
      generated_at: new Date(now).toISOString(),
      day,
      ...st,
      waitlist: this.store.waitlistSize(),
      today: {
        sent_by_agents: this.store.usageByPrefix("send:", day),
        to_outside_addresses: this.store.usage("send-outside", day),
        service_mail: this.store.usage("system-mail", day),
        received: this.store.usage("recv-all", day),
        webhook_calls: this.store.usage("webhook-attempts", day),
        webhook_failures: this.store.usage("webhook-failed", day),
        signups: this.store.usageByPrefix("signup-ip:", day),
      },
      caps: {
        outside_mail_today: cap(this.store.usage("send-outside", day), L.outsideSendsPerDay),
        outside_mail_30_days: cap(this.store.usageSince("send-outside", utcDayMinus(now, 29)), L.outsideSendsPer30Days),
        service_mail_today: cap(this.store.usage("system-mail", day), L.systemMailsPerDay),
        received_today: cap(this.store.usage("recv-all", day), L.receivesPerDay),
        storage_bytes: cap(this.store.storedBytes(), L.maxStoredBytes),
        webhook_calls_today: cap(this.store.usage("webhook-attempts", day), L.webhookAttemptsPerDay),
        waitlist: cap(this.store.waitlistSize(), L.waitlistMax),
      },
      paused_inboxes: this.store.pausedInboxes(),
      recent_reports: recentReports,
      status: this.statusView(1).components.map((c) => ({ name: c.name, status: c.status, uptime_today: c.uptime_percent })),
    };
  }

  /** Email the usage report to the operator. */
  async emailUsageReport(): Promise<boolean> {
    return this.sendOperatorMail(`${this.cfg.serviceName} daily numbers, ${utcDay(this.now())}`, formatUsageReport(this.usageReport()));
  }
}

export type ComponentId = "api" | "website" | "sending";
type State = "ok" | "degraded" | "down";
export interface CheckResult {
  state: State;
  detail?: string;
}
export const COMPONENTS: { id: ComponentId; name: string }[] = [
  { id: "api", name: "API and inboxes" },
  { id: "sending", name: "Sending to outside addresses" },
  { id: "website", name: "Website" },
];
export interface StatusView {
  service: string;
  status: string;
  updated_at: string;
  components: {
    id: ComponentId;
    name: string;
    status: string;
    detail?: string;
    since: string | null;
    checked_at: string | null;
    uptime_percent: number | null;
    history: { day: string; uptime: number | null }[];
  }[];
}

function parseState(v: string | undefined): { shown: State; since: number; bad: number; detail: string | null; checked: number } {
  try {
    const j = JSON.parse(v ?? "") as { shown?: State; since?: number; bad?: number; detail?: string | null; checked?: number };
    return { shown: j.shown ?? "ok", since: j.since ?? 0, bad: j.bad ?? 0, detail: j.detail ?? null, checked: j.checked ?? 0 };
  } catch {
    return { shown: "ok", since: 0, bad: 0, detail: null, checked: 0 };
  }
}

function minutes(ms: number): string {
  const m = Math.max(1, Math.round(ms / 60_000));
  return m < 90 ? `${m} min` : `${Math.round(m / 60)} h`;
}

/** Counter key for one UTC hour, e.g. "2026-12-17T01" (cleaned up with the daily counters). */
export function hourKey(ms: number): string {
  return new Date(ms).toISOString().slice(0, 13);
}

/** The usage report as plain text, for email. */
export function formatUsageReport(r: ReturnType<MailService["usageReport"]>): string {
  const pct = (c: { used: number; limit: number | null; percent: number | null }) => (c.limit ? `${c.used.toLocaleString("en-US")} of ${c.limit.toLocaleString("en-US")} (${c.percent}%)` : `${c.used.toLocaleString("en-US")} (no cap)`);
  const mb = (n: number) => `${(n / 1_048_576).toFixed(1)} MB`;
  const lines = [
    `Numbers for ${r.day} (UTC), as of ${r.generated_at.slice(11, 16)} UTC.`,
    "",
    "PEOPLE",
    `  Accounts: ${r.accounts.total} (new: ${r.accounts.new_24h} in the last day, ${r.accounts.new_7d} in the last week)`,
    `  Signed up by agents: ${r.accounts.by_origin.agent ?? 0}, by people: ${r.accounts.by_origin.person ?? 0}`,
    `  Inboxes: ${r.inboxes.by_status.active ?? 0} active, ${r.inboxes.by_status.paused ?? 0} paused (new in the last day: ${r.inboxes.new_24h})`,
    `  Own domains: ${r.domains.verified ?? 0} verified, ${r.domains.pending ?? 0} waiting`,
    `  Waitlist: ${r.waitlist}`,
    "",
    "MAIL TODAY",
    `  Sent by agents: ${r.today.sent_by_agents}`,
    `  To outside addresses: ${r.today.to_outside_addresses}`,
    `  Service mail (codes, links): ${r.today.service_mail}`,
    `  Received: ${r.today.received}`,
    `  Webhook calls: ${r.today.webhook_calls} (${r.today.webhook_failures} failed)`,
    "",
    "HOW CLOSE TO THE CAPS",
    `  Outside mail today: ${pct(r.caps.outside_mail_today)}`,
    `  Outside mail, last 30 days: ${pct(r.caps.outside_mail_30_days)}`,
    `  Service mail today: ${pct(r.caps.service_mail_today)}`,
    `  Received today: ${pct(r.caps.received_today)}`,
    `  Storage: ${r.caps.storage_bytes.limit ? `${mb(r.caps.storage_bytes.used)} of ${mb(r.caps.storage_bytes.limit)} (${r.caps.storage_bytes.percent}%)` : mb(r.caps.storage_bytes.used)}`,
    `  Webhook calls today: ${pct(r.caps.webhook_calls_today)}`,
    "",
    "SPAM AND ABUSE",
    `  Reports: ${r.reports.last_7d} in the last week, ${r.reports.total} in all`,
    ...r.recent_reports.map((x) => `  - ${x.at.slice(0, 10)} ${String(x.address)}: ${x.reason}`),
    `  Paused inboxes: ${r.paused_inboxes.length ? "" : "none"}`,
    ...r.paused_inboxes.map((p) => `  - ${p.address}: ${p.reason ?? ""}`),
    "",
    "STATUS",
    ...r.status.map((c) => `  ${c.name}: ${c.status}${c.uptime_today !== null ? ` (${c.uptime_today}% up today)` : ""}`),
    "",
    "You get this once a day. Anything above 80% of a cap is worth a look.",
  ];
  return lines.join("\n");
}

function sha256Bytes(s: string): Buffer {
  return createHash("sha256").update(s).digest();
}

/** Number of leading zero bits in a hash. */
export function leadingZeroBits(b: Uint8Array): number {
  let n = 0;
  for (const byte of b) {
    if (byte === 0) {
      n += 8;
      continue;
    }
    return n + Math.clz32(byte) - 24;
  }
  return n;
}

/** Solve a proof-of-work challenge (what a client does). */
export function solvePow(challenge: string, bits: number): string {
  for (let i = 0; ; i++) {
    const nonce = i.toString(36);
    if (leadingZeroBits(sha256Bytes(`${challenge}:${nonce}`)) >= bits) return nonce;
  }
}

const defaultResolver: DnsResolver = async (name, rr) => {
  const { promises } = await import("node:dns");
  return (await promises.resolve(name, rr)) as string[][] | string[];
};
