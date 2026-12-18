/**
 * Layer 3: discovery. A domain publishes
 *   _mailpact.<domain> TXT "v=MAILPACT1; policy=https://<domain>/.well-known/mailpact.json"
 * and a JSON policy file saying what agent mail it accepts. A domain that only sends
 * can publish just its signing keys: "v=MAILPACT1; keys=https://..." in DNS, or a
 * file at https://<domain>/.well-known/mailpact-keys.json.
 */
import { resolveTxt as nodeResolveTxt } from "node:dns/promises";
import { domainOf, isAddrSpec, sameAddress } from "./address.js";
import { typeMatches } from "./intent.js";
import { type MailpactKeysFile, validateKeysFile } from "./signature.js";

export const DNS_LABEL = "_mailpact";
export const DNS_VERSION = "MAILPACT1";
export const WELL_KNOWN_PATH = "/.well-known/mailpact.json";
/** Where a domain's signing keys are looked for when neither DNS nor its policy names a keys URL. */
export const WELL_KNOWN_KEYS_PATH = "/.well-known/mailpact-keys.json";
/** Keys files may be cached for at most 1 hour, so a revoked key stops working quickly. */
export const MAX_KEYS_CACHE_MS = 60 * 60 * 1000;
/** Policies may be cached for at most 24 hours. */
export const MAX_POLICY_CACHE_MS = 24 * 60 * 60 * 1000;
const MAX_DOCUMENT_BYTES = 64 * 1024;

export interface DnsRecord {
  version: typeof DNS_VERSION;
  /** HTTPS URL of the policy file. Absent for a send-only domain. */
  policy?: string;
  /** HTTPS URL of mailpact-keys.json. */
  keys?: string;
  /** All tags, including unknown ones (kept for forward compatibility). */
  tags: Record<string, string>;
}

export interface MailpactPolicy {
  mailpact: string;
  accepts_agent_mail: boolean;
  /** Address -> accepted intent type patterns, e.g. ["schedule.*", "info.request"]. */
  addresses?: Record<string, string[]>;
  /** What unlisted addresses are. v0.1 defines "human". */
  default?: string;
  rate_limit?: { per_sender_per_day?: number };
  /** e.g. ["mailpact-signature"]. */
  require?: string[];
  /** HTTPS URL of mailpact-keys.json. */
  keys?: string;
  abuse_contact?: string;
  [extra: string]: unknown;
}

export type TxtResolver = (name: string) => Promise<string[][]>;
export type FetchLike = (url: string, init?: { redirect?: "manual" | "follow" | "error"; signal?: AbortSignal; headers?: Record<string, string> }) => Promise<{
  ok: boolean;
  status: number;
  url?: string;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
  /** When present, read as a stream so an oversized document is cut off early. */
  body?: ReadableStream<Uint8Array> | null;
}>;

export interface DiscoveryOptions {
  resolveTxt?: TxtResolver;
  fetch?: FetchLike;
  /** Milliseconds; default 10 seconds. */
  timeoutMs?: number;
}

/** Parse one TXT record value. Returns null if it is not a valid Mailpact record. */
export function parseDnsRecord(txt: string): DnsRecord | null {
  const tags: Record<string, string> = {};
  const pieces = txt.split(";").map((p) => p.trim()).filter(Boolean);
  for (const p of pieces) {
    const eq = p.indexOf("=");
    if (eq === -1) return null;
    tags[p.slice(0, eq).trim().toLowerCase()] = p.slice(eq + 1).trim();
  }
  // Like DMARC, the version tag must come first.
  if (!pieces[0]?.toLowerCase().startsWith("v=") || tags.v !== DNS_VERSION) return null;
  // At least one of policy (what this domain accepts) and keys (how to check what it signs).
  const { policy, keys } = tags;
  if (!policy && !keys) return null;
  if ((policy !== undefined && !isHttpsUrl(policy)) || (keys !== undefined && !isHttpsUrl(keys))) return null;
  return { version: DNS_VERSION, ...(policy ? { policy } : {}), ...(keys ? { keys } : {}), tags };
}

export function isHttpsUrl(u: string): boolean {
  try {
    return new URL(u).protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Look up _mailpact.<domain>. Returns null when the domain has not opted in
 * (no record, or not exactly one valid record).
 */
export async function lookupDnsRecord(domain: string, opts: DiscoveryOptions = {}): Promise<DnsRecord | null> {
  const resolve = opts.resolveTxt ?? nodeResolveTxt;
  let records: string[][];
  try {
    records = await resolve(`${DNS_LABEL}.${domain.replace(/\.$/, "")}`);
  } catch (e) {
    const code = (e as { code?: string }).code;
    if (code === "ENOTFOUND" || code === "ENODATA") return null;
    throw e;
  }
  const valid = records.map((chunks) => parseDnsRecord(chunks.join(""))).filter((r): r is DnsRecord => r !== null);
  return valid.length === 1 ? valid[0]! : null;
}

async function fetchJson(url: string, opts: DiscoveryOptions): Promise<{ json: unknown; maxAgeMs?: number }> {
  if (!isHttpsUrl(url)) throw new Error(`Refusing non-HTTPS URL ${url}`);
  const doFetch = opts.fetch ?? (globalThis.fetch as unknown as FetchLike);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 10_000);
  try {
    // Redirects are not followed, so a policy cannot bounce to plain HTTP or another host unnoticed.
    const res = await doFetch(url, { redirect: "manual", signal: controller.signal, headers: { accept: "application/json" } });
    if (!res.ok) throw new Error(`GET ${url} returned HTTP ${res.status}`);
    const tooBig = () => new Error(`${url} is larger than ${MAX_DOCUMENT_BYTES} bytes`);
    if (Number(res.headers.get("content-length") ?? "0") > MAX_DOCUMENT_BYTES) throw tooBig();
    let text: string;
    if (res.body && typeof res.body.getReader === "function") {
      // Stop reading at the cap, so a hostile server can't make us hold a huge body in memory.
      const reader = res.body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_DOCUMENT_BYTES) {
          await reader.cancel().catch(() => {});
          throw tooBig();
        }
        chunks.push(value);
      }
      const all = new Uint8Array(size);
      let at = 0;
      for (const c of chunks) {
        all.set(c, at);
        at += c.byteLength;
      }
      text = new TextDecoder().decode(all);
    } else {
      text = await res.text();
      if (Buffer.byteLength(text) > MAX_DOCUMENT_BYTES) throw tooBig();
    }
    const cc = res.headers.get("cache-control") ?? "";
    const m = /max-age=(\d+)/i.exec(cc);
    return { json: JSON.parse(text), ...(m ? { maxAgeMs: parseInt(m[1]!, 10) * 1000 } : {}) };
  } finally {
    clearTimeout(timer);
  }
}

export function validatePolicy(obj: unknown): { ok: boolean; errors: string[] } {
  const errors: string[] = [];
  if (typeof obj !== "object" || obj === null || Array.isArray(obj)) return { ok: false, errors: ["policy must be a JSON object"] };
  const p = obj as Record<string, unknown>;
  if (typeof p.mailpact !== "string") errors.push("mailpact (version) is required");
  if (typeof p.accepts_agent_mail !== "boolean") errors.push("accepts_agent_mail must be true or false");
  if (p.addresses !== undefined) {
    if (typeof p.addresses !== "object" || p.addresses === null || Array.isArray(p.addresses)) errors.push("addresses must be an object");
    else
      for (const [addr, types] of Object.entries(p.addresses)) {
        if (!isAddrSpec(addr)) errors.push(`addresses: "${addr}" is not an email address`);
        if (!Array.isArray(types) || !types.every((t) => typeof t === "string")) errors.push(`addresses.${addr} must be a list of intent types`);
      }
  }
  if (p.default !== undefined && typeof p.default !== "string") errors.push("default must be a string");
  if (p.rate_limit !== undefined) {
    const r = p.rate_limit as Record<string, unknown>;
    if (typeof r !== "object" || r === null) errors.push("rate_limit must be an object");
    else if (r.per_sender_per_day !== undefined && (!Number.isInteger(r.per_sender_per_day) || (r.per_sender_per_day as number) < 0))
      errors.push("rate_limit.per_sender_per_day must be a whole number");
  }
  if (p.require !== undefined && (!Array.isArray(p.require) || !p.require.every((x) => typeof x === "string"))) errors.push("require must be a list of strings");
  if (p.keys !== undefined && (typeof p.keys !== "string" || !isHttpsUrl(p.keys))) errors.push("keys must be an HTTPS URL");
  if (p.abuse_contact !== undefined && !isAddrSpec(p.abuse_contact)) errors.push("abuse_contact must be an email address");
  return { ok: errors.length === 0, errors };
}

export async function fetchPolicy(url: string, opts: DiscoveryOptions = {}): Promise<{ policy: MailpactPolicy; maxAgeMs?: number }> {
  const { json, maxAgeMs } = await fetchJson(url, opts);
  const v = validatePolicy(json);
  if (!v.ok) throw new Error(`Invalid Mailpact policy at ${url}: ${v.errors.join("; ")}`);
  return { policy: json as MailpactPolicy, ...(maxAgeMs !== undefined ? { maxAgeMs } : {}) };
}

export async function fetchKeys(url: string, opts: DiscoveryOptions = {}): Promise<MailpactKeysFile> {
  return (await fetchKeysWithAge(url, opts)).keys;
}

async function fetchKeysWithAge(url: string, opts: DiscoveryOptions): Promise<{ keys: MailpactKeysFile; maxAgeMs?: number }> {
  const { json, maxAgeMs } = await fetchJson(url, opts);
  const v = validateKeysFile(json);
  if (!v.ok) throw new Error(`Invalid mailpact-keys.json at ${url}: ${v.errors.join("; ")}`);
  return { keys: json as MailpactKeysFile, ...(maxAgeMs !== undefined ? { maxAgeMs } : {}) };
}

/**
 * Where to fetch a domain's signing keys, in the spec's order: the keys= tag of its DNS
 * record, then the policy's "keys", then https://<domain>/.well-known/mailpact-keys.json.
 */
export function keysUrlFor(d: Pick<DiscoveryResult, "domain" | "record" | "policy">): { url: string; source: "dns" | "policy" | "well-known" } {
  if (d.record?.keys) return { url: d.record.keys, source: "dns" };
  if (d.policy?.keys) return { url: d.policy.keys, source: "policy" };
  return { url: `https://${d.domain}${WELL_KNOWN_KEYS_PATH}`, source: "well-known" };
}

export interface DiscoveryResult {
  domain: string;
  record: DnsRecord | null;
  /** null when the domain has not opted in to receiving agent mail (no record, or a send-only record). */
  policy: MailpactPolicy | null;
  fetchedAt: number;
  expiresAt: number;
}

/**
 * Discover a domain's Mailpact policy, with a cache that never keeps an entry
 * longer than 24 hours (spec Layer 3).
 */
export class PolicyCache {
  private entries = new Map<string, DiscoveryResult>();
  constructor(
    private readonly opts: DiscoveryOptions & { now?: () => number; ttlMs?: number } = {},
  ) {}

  private now(): number {
    return this.opts.now ? this.opts.now() : Date.now();
  }

  async get(domain: string): Promise<DiscoveryResult> {
    const d = domain.toLowerCase().replace(/\.$/, "");
    const hit = this.entries.get(d);
    if (hit && hit.expiresAt > this.now()) return hit;
    const result = await discover(d, { ...this.opts, now: this.now(), ttlMs: this.opts.ttlMs ?? MAX_POLICY_CACHE_MS });
    this.entries.set(d, result);
    return result;
  }

  clear(): void {
    this.entries.clear();
  }
}

export async function discover(domain: string, opts: DiscoveryOptions & { now?: number; ttlMs?: number } = {}): Promise<DiscoveryResult> {
  const now = opts.now ?? Date.now();
  const ttl = Math.min(opts.ttlMs ?? MAX_POLICY_CACHE_MS, MAX_POLICY_CACHE_MS);
  const record = await lookupDnsRecord(domain, opts);
  if (!record) return { domain, record: null, policy: null, fetchedAt: now, expiresAt: now + ttl };
  if (!record.policy) return { domain, record, policy: null, fetchedAt: now, expiresAt: now + ttl };
  const { policy, maxAgeMs } = await fetchPolicy(record.policy, opts);
  const life = Math.min(ttl, maxAgeMs ?? ttl);
  return { domain, record, policy, fetchedAt: now, expiresAt: now + life };
}

// ---------------------------------------------------------------------------
// Deciding how to send

export type SendMode =
  /** Send Mailpact-Structured mail (intent part) to this address. */
  | "agent"
  /** Treat the recipient as a person: send disclosed mail only, no intent. */
  | "human"
  /** Do not send (stopped, or over the rate limit). */
  | "refuse";

export interface SendCheck {
  mode: SendMode;
  reasons: string[];
  /** True when the receiver requires a Mailpact-Signature. */
  requireSignature: boolean;
}

export interface SendCheckOptions {
  /** The intent type you want to send, if any. */
  intentType?: string;
  /** Addresses that sent mailpact.stop or asked to stop. */
  stopList?: StopList;
  rateLimiter?: RateLimiter;
  sender?: string;
}

/**
 * Decide how to send to `recipient` given its domain's policy (null = not opted in).
 * Does not count against the rate limit; call rateLimiter.record() after sending.
 */
export function checkSend(policy: MailpactPolicy | null, recipient: string, opts: SendCheckOptions = {}): SendCheck {
  const reasons: string[] = [];
  if (opts.stopList?.has(recipient)) return { mode: "refuse", reasons: ["recipient asked this agent to stop"], requireSignature: false };
  const requireSignature = policy?.require?.includes("mailpact-signature") ?? false;
  if (policy && opts.rateLimiter && opts.sender) {
    const limit = policy.rate_limit?.per_sender_per_day;
    if (limit !== undefined && opts.rateLimiter.count(opts.sender, domainOf(recipient)) >= limit)
      return { mode: "refuse", reasons: [`rate limit of ${limit} messages per day reached`], requireSignature };
  }
  if (!policy) return { mode: "human", reasons: ["domain has no Mailpact policy; treat the recipient as a person"], requireSignature };
  if (!policy.accepts_agent_mail) return { mode: "human", reasons: ["domain does not accept agent mail"], requireSignature };
  const entry = Object.entries(policy.addresses ?? {}).find(([a]) => sameAddress(a, recipient));
  if (!entry) {
    reasons.push(`address not listed; default is "${policy.default ?? "human"}"`);
    return { mode: "human", reasons, requireSignature };
  }
  if (opts.intentType === undefined) return { mode: "agent", reasons: ["address accepts agent mail"], requireSignature };
  if (entry[1].some((p) => typeMatches(p, opts.intentType!))) return { mode: "agent", reasons: [`address accepts ${opts.intentType}`], requireSignature };
  return { mode: "human", reasons: [`address does not accept ${opts.intentType}`], requireSignature };
}

// ---------------------------------------------------------------------------
// Stop list and rate limiting (in-memory defaults; swap in your own storage)

export interface StopList {
  has(address: string): boolean;
  add(address: string): void;
}

export class MemoryStopList implements StopList {
  private set = new Set<string>();
  has(address: string): boolean {
    return this.set.has(address.toLowerCase());
  }
  add(address: string): void {
    this.set.add(address.toLowerCase());
  }
}

export interface RateLimiter {
  count(sender: string, recipientDomain: string): number;
  record(sender: string, recipientDomain: string): void;
}

/** Counts sends per sender per recipient domain over a rolling 24 hours. */
export class MemoryRateLimiter implements RateLimiter {
  private log = new Map<string, number[]>();
  constructor(private readonly now: () => number = Date.now) {}
  private key(s: string, d: string) {
    return `${s.toLowerCase()}|${d.toLowerCase()}`;
  }
  count(sender: string, recipientDomain: string): number {
    const cutoff = this.now() - 24 * 60 * 60 * 1000;
    const times = (this.log.get(this.key(sender, recipientDomain)) ?? []).filter((t) => t > cutoff);
    this.log.set(this.key(sender, recipientDomain), times);
    return times.length;
  }
  record(sender: string, recipientDomain: string): void {
    const k = this.key(sender, recipientDomain);
    this.log.set(k, [...(this.log.get(k) ?? []), this.now()]);
  }
}

/**
 * Make a key lookup for evaluateIncoming: finds the sender domain's keys URL (DNS keys= tag,
 * policy "keys", or the well-known path) and fetches mailpact-keys.json. Keys are cached for
 * at most 1 hour (less if the server's Cache-Control says so), so revocations take effect
 * quickly. A domain with no keys file anywhere gives null.
 */
export function keysFromDiscovery(
  cache: PolicyCache,
  opts: DiscoveryOptions & { now?: () => number } = {},
): (domain: string) => Promise<MailpactKeysFile | null> {
  const keyCache = new Map<string, { keys: MailpactKeysFile | null; expiresAt: number }>();
  const now = opts.now ?? Date.now;
  return async (domain: string) => {
    const d = await cache.get(domain);
    const { url, source } = keysUrlFor(d);
    const hit = keyCache.get(url);
    if (hit && hit.expiresAt > now()) return hit.keys;
    let keys: MailpactKeysFile | null;
    let maxAgeMs: number | undefined;
    try {
      ({ keys, maxAgeMs } = await fetchKeysWithAge(url, opts));
    } catch (e) {
      // Only the well-known guess may be missing; a URL the domain named must work.
      if (source !== "well-known") throw e;
      keys = null;
    }
    keyCache.set(url, { keys, expiresAt: now() + Math.min(MAX_KEYS_CACHE_MS, maxAgeMs ?? MAX_KEYS_CACHE_MS) });
    return keys;
  };
}
