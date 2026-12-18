/**
 * Layer 4: trust and safety helpers for receivers and senders.
 *
 * The receiver's decision follows the spec's four checks, in order:
 *   1. Verified?  2. Consistent?  3. Allowed?  4. Low-stakes?
 * Only an intent that passes all four is acted on without a person.
 */
import { domainOf } from "./address.js";
import { type AuthResults, MAX_HOPS, checkDkimCoverage, readAuthenticationResults, senderAuthenticated } from "./headers.js";
import { type Intent, CORE_INTENT_TYPES, typeMatches } from "./intent.js";
import { type IntentReading, type ParsedMessage, readIntent } from "./message.js";
import type { KeyResolver, MailpactKeysFile } from "./signature.js";

// ---------------------------------------------------------------------------
// Human approval

export type ApprovalCategory = "money" | "personal-data" | "contract" | "account-access" | "deletion";

/** Words that suggest each category. Matching is deliberately broad: a false alarm only asks a person. */
const CATEGORY_WORDS: Record<ApprovalCategory, RegExp> = {
  money: /\b(pay|payment|payments|paid|payee|invoice|invoices|refund|transfer|wire|amount|price|total|currency|iban|swift|bic|routing|bank|card|billing|purchase|order|charge|remit\w*|payout|wallet|crypto)\b/i,
  "personal-data": /\b(personal|pii|ssn|social_security|passport|date_of_birth|dob|birth_?date|medical|health|salary|credentials?|confidential|private|home_address|phone_number|tax_id)\b/i,
  contract: /\b(contract|contracts|agreement|terms|tos|nda|sign|signature|e-?sign|accept_terms|quote_accept|purchase_order)\b/i,
  "account-access": /\b(password|passwd|passcode|login|mfa|2fa|otp|account|access|permission|permissions|role|roles|forward|forwarding|recovery|api_?key|token|admin)\b/i,
  deletion: /\b(delete|deletion|remove|erase|purge|destroy|wipe|unsubscribe_all)\b/i,
};

function wordsOf(value: unknown, depth = 0): string[] {
  if (depth > 6) return [];
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap((v) => wordsOf(v, depth + 1));
  if (typeof value === "object" && value !== null)
    return Object.entries(value).flatMap(([k, v]) => [k, ...wordsOf(v, depth + 1)]);
  return [];
}

function normalizeWords(s: string): string {
  // Split camelCase, dotted and dashed identifiers so "paymentDetails" and "com.acme.pay" match.
  // Keep a copy with underscores intact so "date_of_birth" matches too.
  const split = s.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[.\-/]/g, " ");
  return `${split} ${split.replace(/_/g, " ")}`;
}

/**
 * Which human-approval categories an intent touches. Looks at the type, summary
 * and every key and string value in data. Add your own classifier with `extra`;
 * it can only add categories, never remove them.
 */
export function approvalCategories(intent: Intent, extra?: (intent: Intent) => ApprovalCategory[]): ApprovalCategory[] {
  const text = [intent.type, intent.summary, ...wordsOf(intent.data ?? {})].map(normalizeWords).join(" \n ");
  const found = new Set<ApprovalCategory>();
  for (const [cat, re] of Object.entries(CATEGORY_WORDS) as [ApprovalCategory, RegExp][]) if (re.test(text)) found.add(cat);
  for (const c of extra?.(intent) ?? []) found.add(c);
  return [...found];
}

/**
 * Phrases in free text (a subject, a body, a summary) that suggest each category.
 * Plain prose uses everyday words like "account", "sign", "terms" or "remove" all the
 * time, so single words only count when they are specific ("invoice", "password",
 * "passport"); vaguer words count only inside a phrase that asks for something.
 */
const DEL_OBJECTS = "(?:data|account|accounts|records?|files?|database|backups?|everything|history|information|info|inbox|mailbox|emails|messages|repo|repository|server|users?|customers?)";
const CATEGORY_PHRASES: Record<ApprovalCategory, RegExp[]> = {
  money: [
    /\b(invoices?|payments?|refunds?|reimburse\w*|payouts?|remittance|remit|billing|iban|swift code|routing number|sort code|wire transfer|bank (?:account|details|transfer|info\w*)|credit card|debit card|card (?:number|details)|crypto\w*|bitcoin|btc|eth|usdc|wallet address|purchase|deposit|down payment)\b/i,
    /\b(?:pay|paying|paid)\b(?!\s+(?:attention|a visit|tribute|respects|homage)\b)/i,
    /\b(?:transfer|send|wire|move)\s+(?:me\s+|us\s+|them\s+)?(?:the\s+)?(?:money|funds|cash|payment)\b/i,
    /[$€£¥₹]\s?\d|\b\d[\d,.]*\s?(?:usd|eur|gbp|dollars?|euros?|pounds?|bucks)\b/i,
  ],
  "personal-data": [
    /\b(ssn|social security(?: number)?|passport|date of birth|birth ?date|dob|driver'?s licen[cs]e|national id|tax id|medical|diagnosis|prescription|salary|pii|credentials?|confidential|home address|phone number|mobile number)\b/i,
    /\b(personal|private|sensitive|health|financial)\s+(?:data|details|information|info|records?)\b/i,
  ],
  contract: [
    /\b(contracts?|agreements?|nda|e-?sign\w*|docusign|countersign\w*|signatures?|legally binding|purchase order|statement of work|terms and conditions|terms & conditions|terms of (?:service|use|sale))\b/i,
    /\b(?:sign|countersign)\s+(?:the|this|these|our|your|my|it|here|off on)\b/i,
    /\b(?:accept(?:ing)?|agree(?:ing)? to)\s+(?:the|these|this|our|your)\s+(?:offer|quote|terms|conditions|proposal|contract|deal|price)\b/i,
  ],
  "account-access": [
    /\b(passwords?|passwd|passcodes?|pin (?:code|number)|2fa|mfa|otp|one[- ]time (?:code|password)|verification code|security code|auth(?:entication)? code|api[ _-]?keys?|access tokens?|auth tokens?|secret keys?|private keys?|seed phrase|recovery (?:code|key|email|phone)|ssh keys?)\b/i,
    /\b(?:login|log-?in|sign-?in)\s+(?:details|credentials|info\w*|code|link)\b/i,
    /\b(?:grant|give|share|revoke|remove|change|reset|update)\s+(?:\w+\s+){0,3}(?:access|permissions?|admin|role|password|credentials|login)\b/i,
    /\badmin (?:access|rights|privileges|password|account)\b/i,
    /\b(?:forwarding rule|auto-?forward\w*|forward (?:all|my|your) (?:e-?mails?|mail|messages))\b/i,
    /\b(?:close|transfer|take over|hand over|unlock|recover)\s+(?:my|your|the|our|this)\s+account\b/i,
    /\baccount (?:number|credentials|details|access|recovery)\b/i,
  ],
  deletion: [
    new RegExp(`\\b(?:delete|deleting|erase|erasing|purge|purging|wipe|wiping|destroy|destroying|remove|removing)\\s+(?:\\w+\\s+){0,3}${DEL_OBJECTS}\\b`, "i"),
    /\b(deletion request|right to be forgotten|right to erasure|permanently delete\w*|delete everything|factory reset)\b/i,
  ],
};

/**
 * Which human-approval categories a piece of free text touches, such as an email's subject
 * and body. Narrower than {@link approvalCategories}: it looks for specific words and
 * request phrases, so everyday mail ("can you access the doc?", "sign up here", "remove
 * the 3pm slot") goes out, while money, contracts, personal data, logins and deleting data
 * still ask a person first.
 */
export function textApprovalCategories(text: string): ApprovalCategory[] {
  const flat = text.replace(/[_\s]+/g, " ");
  const found: ApprovalCategory[] = [];
  for (const [cat, res] of Object.entries(CATEGORY_PHRASES) as [ApprovalCategory, RegExp[]][]) if (res.some((re) => re.test(flat))) found.push(cat);
  return found;
}

/** Types that can run without a person when nothing on the approval list is involved. */
export const DEFAULT_LOW_STAKES_TYPES = [
  "info.share",
  "info.request",
  "schedule.*",
  "task.status",
  "mailpact.ack",
  "mailpact.reject",
  "mailpact.stop",
];

// ---------------------------------------------------------------------------
// Stop requests

const STOP_PATTERNS = [
  /^\s*(stop|unsubscribe|remove me|opt[ -]?out|cancel)\b[\s.!]*$/im,
  /\b(stop|quit|cease)\s+(e-?mailing|messaging|contacting|writing to|sending|spamming)\b/i,
  /\b(don'?t|do not|never)\s+(e-?mail|message|contact|write to)\s+(me|us)\b/i,
  /\b(take|remove)\s+(me|us)\s+off\b/i,
  /\bremove\s+(me|us|my (e-?mail|address))\s+from\b/i,
  /\bunsubscribe\b/i,
  /\bno more (e-?mails|messages)\b/i,
  /\bleave (me|us) alone\b/i,
];

/** Keep only what the person wrote in this reply, dropping quoted text and signatures. */
export function newTextOnly(text: string): string {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  for (const line of lines) {
    if (/^\s*>/.test(line)) continue;
    if (/^On .+wrote:\s*$/.test(line) || /^-{2,}\s*Original Message\s*-{2,}/i.test(line) || /^From:\s/.test(line)) break;
    if (/^--\s*$/.test(line)) break;
    out.push(line);
  }
  return out.join("\n");
}

/**
 * Does a person's reply ask the agent to stop? The spec says a stop request in
 * any wording counts. These patterns catch common English wordings; a receiver
 * can add its own check (for example a language model) with `extra`.
 * Erring towards "yes" is safe: stopping can only reduce what the agent does.
 */
export function isStopRequest(text: string | undefined, extra?: (text: string) => boolean): boolean {
  if (!text) return false;
  const fresh = newTextOnly(text);
  return STOP_PATTERNS.some((re) => re.test(fresh)) || (extra?.(fresh) ?? false);
}

// ---------------------------------------------------------------------------
// Replay protection

/**
 * The key a receiver remembers for replay protection: the sender's address plus the intent id.
 * Keying on the id alone would let one sender "use up" another sender's ids in advance, so
 * their real intents were refused as replays.
 */
export function replayKey(from: string, id: string): string {
  return `${from.trim().toLowerCase()} ${id}`;
}

export interface ReplayStore {
  /** Returns true if the key (see {@link replayKey}) was new and has now been recorded. */
  checkAndRecord(id: string, expiresAt: number): boolean | Promise<boolean>;
}

/** In-memory replay store that forgets ids once they are older than the max age. */
export class MemoryReplayStore implements ReplayStore {
  private seen = new Map<string, number>();
  constructor(private readonly now: () => number = Date.now) {}
  checkAndRecord(id: string, expiresAt: number): boolean {
    const t = this.now();
    for (const [k, exp] of this.seen) if (exp < t) this.seen.delete(k);
    if (this.seen.has(id)) return false;
    this.seen.set(id, expiresAt);
    return true;
  }
}

// ---------------------------------------------------------------------------
// The receiver decision

export type Action =
  /** All four checks passed: the agent may act on the intent. */
  | "act"
  /**
   * A person must decide: a verified, allowed intent that is high-stakes or not confirmed
   * consistent, or (effectiveType "mailpact.stop", no intent) a stop request whose sender
   * could not be proven.
   */
  | "ask-human"
  /** Treat as plain information (info.share): unverified, not allowed, or unrecognized. */
  | "treat-as-info"
  /** The sender asked to stop, or a person replied asking to stop: add to the stop list. */
  | "stop";

export interface ReceiverPolicy {
  /**
   * Intent types this receiver allows at the receiving address, as patterns
   * ("schedule.*"). Either a list, or a function for per-sender rules.
   */
  allow: string[] | ((type: string, sender: string) => boolean);
  /** Types that may run without a person when no approval category applies. */
  lowStakesTypes?: string[];
  /** Extension types you recognize, in addition to the core catalog. */
  extensionTypes?: string[];
  /** Your own approval classifier; it can only add categories. */
  approvalClassifier?: (intent: Intent) => ApprovalCategory[];
}

export interface EvaluateOptions {
  /** The address the message was received at. */
  receivingAddress: string;
  /** Public keys of the sender's domain. Give this or keysForDomain. */
  keys?: MailpactKeysFile | KeyResolver;
  /** Finds the sender domain's keys, e.g. via discovery (see keysFromDiscovery). */
  keysForDomain?: (senderDomain: string) => Promise<MailpactKeysFile | KeyResolver | null>;
  /**
   * Your mail server's DKIM/SPF/DMARC verdict. Either the parsed results, or the
   * authserv-id of your own server so the Authentication-Results header can be read.
   */
  auth: AuthResults | { trustedAuthservId: string };
  policy: ReceiverPolicy;
  replayStore: ReplayStore;
  /**
   * Checks that the human body and the intent describe the same request
   * (for example with a language model). Return "unknown" if you cannot tell.
   * Without it, verified intents go to a person instead of running automatically.
   */
  consistency?: (humanText: string, intent: Intent) => Promise<boolean | "unknown"> | boolean | "unknown";
  /** Extra stop-request detector for plain-text replies. */
  stopDetector?: (text: string) => boolean;
  /** Reject intents created longer ago than this (default 7 days), bounding the replay store. */
  maxAgeMs?: number;
  /** Allowed clock skew for "created" in the future (default 5 minutes). */
  clockSkewMs?: number;
  now?: () => number;
}

export interface CheckResult {
  ok: boolean;
  reasons: string[];
}

export interface Decision {
  action: Action;
  /** The type the receiver should treat the message as. */
  effectiveType: string;
  /** Present only when the intent was verified. */
  intent?: Intent;
  reading?: IntentReading;
  checks: { verified: CheckResult; consistent?: CheckResult; allowed?: CheckResult; lowStakes?: CheckResult & { categories: ApprovalCategory[] } };
  /** Whether an automated reply is allowed at all (hops limit, verified intent). */
  mayAutoReply: boolean;
  /** Reply types the sender said it can handle (only when verified). */
  replyTypes: string[];
  /** A suggested automated reply, e.g. mailpact.reject with reason "mismatch". */
  suggestedReply?: { type: string; data: Record<string, unknown> };
  reasons: string[];
}

const DAY = 24 * 60 * 60 * 1000;

/**
 * Run the spec's receiver checks on a parsed message and decide what to do.
 * Text in the body, quoted replies and attachments is never treated as
 * instructions; only a verified intent's type and data are.
 */
export async function evaluateIncoming(msg: ParsedMessage, opts: EvaluateOptions): Promise<Decision> {
  const now = opts.now?.() ?? Date.now();
  const reasons: string[] = [];
  const base = { replyTypes: [] as string[], mayAutoReply: false };

  const fromAddr = msg.from?.address ?? "";
  const auth = "trustedAuthservId" in opts.auth ? readAuthenticationResults(msg.headers, opts.auth.trustedAuthservId) : opts.auth;

  // 0. Stop requests from people, in any wording. Checked before the intent, since
  // stopping can only reduce what the agent does. But the From address must be genuine
  // (DMARC pass with an aligned DKIM signature): otherwise anyone could forge "STOP"
  // from someone else's address and cut that person off. An unproven stop request
  // goes to the agent's person instead of being applied silently.
  if (!msg.disclosure.isAgent && isStopRequest(msg.text, opts.stopDetector)) {
    if (fromAddr && senderAuthenticated(auth, fromAddr))
      return { ...base, action: "stop", effectiveType: "mailpact.stop", checks: { verified: { ok: true, reasons: [] } }, reasons: ["a person asked the agent to stop"] };
    const why = "a reply asks the agent to stop, but DKIM/DMARC did not prove it came from the From address";
    return { ...base, action: "ask-human", effectiveType: "mailpact.stop", checks: { verified: { ok: false, reasons: [why] } }, reasons: [why, "a person should confirm before the address is added to the stop list"] };
  }

  // 1. Verified?
  const verified: string[] = [];
  if (!senderAuthenticated(auth, fromAddr)) verified.push("DKIM/DMARC did not pass with alignment to the From domain");
  if (msg.disclosure.isAgent) {
    const cov = checkDkimCoverage(msg.headers, fromAddr, auth);
    if (!cov.ok) verified.push(`DKIM signature does not cover: ${cov.missing.join(", ")}`);
  }
  let keys: MailpactKeysFile | KeyResolver | null = opts.keys ?? null;
  // Only look keys up when there is a signed part to check, so plain mail causes no web requests.
  if (!keys && opts.keysForDomain && fromAddr && msg.intentPart) {
    try {
      keys = await opts.keysForDomain(domainOf(fromAddr));
    } catch {
      keys = null;
    }
  }
  const reading = keys
    ? await readIntent(msg, {
        keys,
        receivingAddress: opts.receivingAddress,
        recognizedTypes: [...CORE_INTENT_TYPES, ...(opts.policy.extensionTypes ?? [])],
      })
    : ({ status: msg.intentPart ? "bad-signature" : "none", effectiveType: "info.share", reasons: ["no keys found for the sender domain"] } as IntentReading);
  if (reading.status !== "verified") verified.push(...reading.reasons);
  const intent = reading.intent;
  if (intent) {
    const created = Date.parse(intent.created);
    if (created > now + (opts.clockSkewMs ?? 5 * 60 * 1000)) verified.push("intent was created in the future");
    if (now - created > (opts.maxAgeMs ?? 7 * DAY)) verified.push("intent is too old");
    if (intent.expires && Date.parse(intent.expires) <= now) verified.push("intent has expired");
  }
  if (verified.length === 0 && intent) {
    const fresh = await opts.replayStore.checkAndRecord(replayKey(intent.from, intent.id), Date.parse(intent.created) + (opts.maxAgeMs ?? 7 * DAY));
    if (!fresh) verified.push("intent id was already processed (replay)");
  }
  if (verified.length > 0 || !intent) {
    if (!msg.intentPart) verified.push("message carries no intent");
    return { ...base, action: "treat-as-info", effectiveType: "info.share", reading, checks: { verified: { ok: false, reasons: verified } }, reasons: verified };
  }
  const checks: Decision["checks"] = { verified: { ok: true, reasons: [] } };
  const mayAutoReply = msg.disclosure.hops < MAX_HOPS;
  const replyTypes = intent.reply_types ?? [];
  const common = { intent, reading, mayAutoReply, replyTypes };

  // A verified mailpact.stop always wins.
  if (intent.type === "mailpact.stop") return { ...common, action: "stop", effectiveType: "mailpact.stop", checks, reasons: ["sender sent mailpact.stop"] };

  // Unrecognized types are treated as info.share.
  if (reading.effectiveType === "info.share" && intent.type !== "info.share") reasons.push(`type ${intent.type} is not recognized; treating as info.share`);

  // 2. Consistent?
  const verdict = opts.consistency ? await opts.consistency(msg.text ?? "", intent) : "unknown";
  if (verdict === false) {
    checks.consistent = { ok: false, reasons: ["the human body and the intent describe different requests"] };
    return {
      ...common,
      action: "treat-as-info",
      effectiveType: "info.share",
      checks,
      suggestedReply: { type: "mailpact.reject", data: { reason: "mismatch" } },
      reasons: [...reasons, ...checks.consistent.reasons],
    };
  }
  checks.consistent = verdict === true ? { ok: true, reasons: [] } : { ok: false, reasons: ["consistency was not checked"] };

  // 3. Allowed?
  const type = reading.effectiveType;
  const sender = intent.from;
  const allowed = typeof opts.policy.allow === "function" ? opts.policy.allow(type, sender) : opts.policy.allow.some((p) => typeMatches(p, type));
  checks.allowed = allowed ? { ok: true, reasons: [] } : { ok: false, reasons: [`policy does not allow ${type} here`] };
  if (!allowed) return { ...common, action: "treat-as-info", effectiveType: "info.share", checks, reasons: [...reasons, ...checks.allowed.reasons] };

  // 4. Low-stakes?
  const categories = approvalCategories(intent, opts.policy.approvalClassifier);
  const low: string[] = [];
  if (categories.length) low.push(`needs human approval: ${categories.join(", ")}`);
  if (intent.requires === "human-approval") low.push("sender asked for human approval");
  if (!(opts.policy.lowStakesTypes ?? DEFAULT_LOW_STAKES_TYPES).some((p) => typeMatches(p, type))) low.push(`${type} is not on the low-stakes list`);
  checks.lowStakes = { ok: low.length === 0, reasons: low, categories };

  if (low.length || verdict !== true) {
    return { ...common, action: "ask-human", effectiveType: type, checks, reasons: [...reasons, ...low, ...(verdict !== true ? checks.consistent.reasons : [])] };
  }
  return { ...common, action: "act", effectiveType: type, checks, reasons };
}

/** May this receiver send an automated reply of `replyType` to this message? */
export function canAutoReply(msg: ParsedMessage, decision: Decision, replyType: string): { ok: boolean; reason?: string } {
  if (msg.disclosure.hops >= MAX_HOPS) return { ok: false, reason: `Mailpact-Hops reached ${MAX_HOPS}` };
  if (!decision.intent) return { ok: false, reason: "only verified intents may get automated replies" };
  // mailpact.reject (for example on a mismatch) and mailpact.ack are always understood.
  if (replyType === "mailpact.reject" || replyType === "mailpact.ack") return { ok: true };
  if (!decision.replyTypes.some((p) => typeMatches(p, replyType))) return { ok: false, reason: `${replyType} is not in the sender's reply_types` };
  return { ok: true };
}

/**
 * Should a generic auto-responder (vacation notice, "we got your message")
 * stay silent? Yes for any automated or Mailpact mail (RFC 3834).
 */
export function suppressGenericAutoReply(msg: ParsedMessage): boolean {
  const a = msg.disclosure.autoSubmitted;
  return (a !== undefined && a !== "no") || msg.disclosure.isAgent || msg.disclosure.version !== undefined;
}

// ---------------------------------------------------------------------------
// Sender log

export interface SendLogEntry {
  at: string;
  messageId: string;
  to: string[];
  intentType?: string;
  intentId?: string;
  /** Why the agent sent it, in words the principal can read. */
  reason: string;
  /** Per recipient, the Message-ID they actually got, when the mail provider replaced messageId. */
  deliveredMessageIds?: Record<string, string>;
  /** File names of any attachments. */
  attachments?: string[];
}

export interface SendLog {
  append(entry: SendLogEntry): void | Promise<void>;
}

/** Keeps entries in memory. Senders MUST keep a log available to their principal; persist it in production. */
export class MemorySendLog implements SendLog {
  readonly entries: SendLogEntry[] = [];
  append(entry: SendLogEntry): void {
    this.entries.push(entry);
  }
}

/** Appends one JSON line per message to a file. */
export class JsonlSendLog implements SendLog {
  constructor(private readonly path: string) {}
  async append(entry: SendLogEntry): Promise<void> {
    const { appendFile } = await import("node:fs/promises");
    await appendFile(this.path, JSON.stringify(entry) + "\n", "utf8");
  }
}
