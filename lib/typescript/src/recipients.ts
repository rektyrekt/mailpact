/**
 * Holding mail to new recipients (sender side).
 *
 * An agent that can email anyone can be talked into emailing the wrong person. A simple
 * guard is to let the agent's person approve the first message to anyone new, and to let
 * them name addresses or whole domains that never need an OK. This module holds only the
 * rules, with no storage, so a self-hosted MCP server and a hosted service (CarrierBots)
 * decide in exactly the same way.
 */
import { domainOf, sameAddress } from "./address.js";

/** "all": every outgoing message waits for the person. "new_recipients": only mail to someone new. */
export type HoldMode = "all" | "new_recipients";

export interface RecipientRules {
  /** Off: nothing is held by these rules (other checks, like money or contracts, still apply). */
  hold: boolean;
  /** Default "all". */
  mode?: HoldMode;
  /** Cleaned entries from {@link normalizeAllowEntry}: "name@domain" or "@domain". */
  allow?: string[];
  /** The agent's own person or people (and any alias that reaches them). Never held. */
  owners?: string[];
}

/** Most entries an allowed-recipients list may hold. */
export const MAX_ALLOW_ENTRIES = 50;

const DOMAIN_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;
const LOCAL_RE = /^[a-z0-9!#$%&'*+/=?^_`{|}~.-]{1,64}$/;

/**
 * Clean one allowed-recipients entry. "name@domain" stays an exact address. "@domain",
 * "*@domain" and a bare "domain" all become "@domain", which matches that exact domain
 * only (not its subdomains). Returns null for anything else.
 */
export function normalizeAllowEntry(entry: string): string | null {
  const e = entry.trim().toLowerCase();
  if (!e) return null;
  const at = e.lastIndexOf("@");
  if (at === -1) return DOMAIN_RE.test(e) ? `@${e}` : null;
  const local = e.slice(0, at);
  const domain = e.slice(at + 1);
  if (!DOMAIN_RE.test(domain)) return null;
  if (local === "" || local === "*") return `@${domain}`;
  if (!LOCAL_RE.test(local) || local.startsWith(".") || local.endsWith(".") || local.includes("..")) return null;
  return `${local}@${domain}`;
}

/**
 * Clean a whole list: lower-cased, duplicates dropped, at most {@link MAX_ALLOW_ENTRIES}.
 * Entries that aren't an address or a domain are returned in `invalid` so the caller can refuse them.
 */
export function normalizeAllowList(entries: string[]): { allow: string[]; invalid: string[]; tooMany: boolean } {
  const allow: string[] = [];
  const invalid: string[] = [];
  for (const raw of entries) {
    const n = normalizeAllowEntry(raw);
    if (n === null) invalid.push(raw);
    else if (!allow.includes(n)) allow.push(n);
  }
  return { allow, invalid, tooMany: allow.length > MAX_ALLOW_ENTRIES };
}

/** Is this address covered by an allowed-recipients list (exact address, or "@" plus its exact domain)? */
export function isAllowedRecipient(address: string, allow: string[] = []): boolean {
  const a = address.trim().toLowerCase();
  return allow.includes(a) || allow.includes(`@${domainOf(a)}`);
}

export interface HoldCheckOptions {
  /**
   * Has this agent already sent to this address successfully? Only the agent's own
   * accepted sends count. Someone who merely wrote in first does not, since a From
   * address can be forged.
   */
  isKnown?: (address: string) => boolean;
}

/**
 * Which recipients need the person's OK before this message may go out. An empty list
 * means send now. If the list is not empty, hold the WHOLE message. Mail the person
 * already approved should skip this check.
 */
export function recipientsNeedingApproval(recipients: string[], rules: RecipientRules, opts: HoldCheckOptions = {}): string[] {
  if (!rules.hold) return [];
  const mode = rules.mode ?? "all";
  const out: string[] = [];
  for (const r of recipients) {
    const a = r.trim().toLowerCase();
    if ((rules.owners ?? []).some((o) => sameAddress(o, a))) continue;
    if (isAllowedRecipient(a, rules.allow)) continue;
    if (mode === "new_recipients" && opts.isKnown?.(a)) continue;
    if (!out.includes(a)) out.push(a);
  }
  return out;
}
