/**
 * Layer 1: disclosure headers, plus what DKIM must cover and how to read a
 * receiver's own authentication results.
 */
import { type Address, domainOf, parseAddressList } from "./address.js";
import { type Header, getHeader, getHeaders } from "./mime.js";

export type Autonomy = "autonomous" | "human-reviewed" | "human-approved";
export const AUTONOMY_VALUES: readonly Autonomy[] = ["autonomous", "human-reviewed", "human-approved"];

/** Receivers MUST NOT auto-reply once Mailpact-Hops reaches this value. */
export const MAX_HOPS = 10;

export interface Disclosure {
  /** True if Agent-of or Agent-attribution is present (Chuang draft: either marks agent mail). */
  isAgent: boolean;
  agentOf: Address[];
  /** Decoded Agent-attribution JSON, or null. */
  agentAttribution: unknown;
  version?: string;
  autonomy?: Autonomy;
  /** Mailpact-Hops, 0 when absent. NaN never appears: malformed values are reported in problems and read as MAX_HOPS. */
  hops: number;
  autoSubmitted?: string;
  aiProcessingPreference?: string;
  signature?: string;
  listUnsubscribe?: string;
  listUnsubscribePost?: string;
  /** Spec violations found while reading the headers. */
  problems: string[];
}

export function encodeAgentAttribution(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64");
}

export function decodeAgentAttribution(value: string): unknown {
  return JSON.parse(Buffer.from(value.replace(/\s+/g, ""), "base64").toString("utf8"));
}

export function readDisclosure(headers: Header[]): Disclosure {
  const problems: string[] = [];
  const agentOfRaw = getHeaders(headers, "Agent-of");
  const agentOf = agentOfRaw.flatMap((v) => parseAddressList(v));
  let agentAttribution: unknown = null;
  const attr = getHeader(headers, "Agent-attribution");
  if (attr !== undefined) {
    try {
      agentAttribution = decodeAgentAttribution(attr);
    } catch {
      problems.push("Agent-attribution is not base64-encoded JSON");
    }
  }
  const isAgent = agentOfRaw.length > 0 || attr !== undefined;
  const version = getHeader(headers, "Mailpact-Version")?.trim();
  const autonomyRaw = getHeader(headers, "Mailpact-Autonomy")?.trim().toLowerCase();
  const autonomy = AUTONOMY_VALUES.find((a) => a === autonomyRaw);
  if (autonomyRaw !== undefined && !autonomy) problems.push(`Mailpact-Autonomy has unknown value "${autonomyRaw}"`);
  const hopsRaw = getHeader(headers, "Mailpact-Hops")?.trim();
  let hops = 0;
  if (hopsRaw !== undefined) {
    if (/^\d{1,4}$/.test(hopsRaw)) hops = parseInt(hopsRaw, 10);
    else {
      problems.push("Mailpact-Hops is not a number; treating it as the limit");
      hops = MAX_HOPS;
    }
  }
  if (version !== undefined || autonomyRaw !== undefined) {
    if (agentOf.length === 0) problems.push("Agent-of is required");
    if (version === undefined) problems.push("Mailpact-Version is required");
    if (autonomyRaw === undefined) problems.push("Mailpact-Autonomy is required");
  }
  return {
    isAgent,
    agentOf,
    agentAttribution,
    version,
    autonomy,
    hops,
    autoSubmitted: getHeader(headers, "Auto-Submitted")?.trim().toLowerCase(),
    aiProcessingPreference: getHeader(headers, "AI-Processing-Preference")?.trim(),
    signature: getHeader(headers, "Mailpact-Signature")?.replace(/\s+/g, ""),
    listUnsubscribe: getHeader(headers, "List-Unsubscribe"),
    listUnsubscribePost: getHeader(headers, "List-Unsubscribe-Post"),
    problems,
  };
}

// ---------------------------------------------------------------------------
// DKIM

/**
 * Header fields the sender's DKIM signature MUST cover for this message:
 * From, Agent-of, Agent-attribution (when present) and every Mailpact-* field.
 * Pass the result to your DKIM signer's header list.
 */
export function dkimHeadersToSign(headers: Header[]): string[] {
  const names = new Set<string>(["From"]);
  for (const h of headers) {
    const n = h.name.toLowerCase();
    if (n === "agent-of" || n === "agent-attribution" || n.startsWith("mailpact-")) names.add(h.name);
  }
  // Also good practice: Subject, To, Date, Message-ID, Auto-Submitted.
  for (const n of ["To", "Subject", "Date", "Message-ID", "Auto-Submitted", "In-Reply-To", "References"]) {
    if (getHeader(headers, n) !== undefined) names.add(n);
  }
  return [...names];
}

export interface DkimSignatureTags {
  d?: string;
  s?: string;
  h: string[];
  /** The signature itself (b=), without spaces. */
  b?: string;
}

export function parseDkimSignature(value: string): DkimSignatureTags {
  const tags: Record<string, string> = {};
  for (const part of value.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    tags[part.slice(0, eq).trim().toLowerCase()] = part.slice(eq + 1).replace(/\s+/g, "");
  }
  return { d: tags.d?.toLowerCase(), s: tags.s, h: (tags.h ?? "").split(":").filter(Boolean).map((x) => x.toLowerCase()), ...(tags.b ? { b: tags.b } : {}) };
}

/** Relaxed alignment, approximated without the Public Suffix List: same domain or a parent/child of it. */
export function relaxedAligned(a: string, b: string): boolean {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  return x === y || x.endsWith(`.${y}`) || y.endsWith(`.${x}`);
}

export interface DkimCoverage {
  /** True if some DKIM-Signature aligned with the From domain lists every required field. */
  ok: boolean;
  /** Required fields not covered by the best aligned signature. */
  missing: string[];
  /** d= of the signature that was checked, if any. */
  domain?: string;
}

/**
 * Check that a DKIM-Signature aligned with the From domain covers the disclosure
 * headers. This only inspects the h= tag; whether the signature actually verifies
 * must come from your mail server (see readAuthenticationResults).
 */
export function checkDkimCoverage(headers: Header[], fromAddress: string, auth?: AuthResults): DkimCoverage {
  const required = new Set(["from"]);
  for (const h of headers) {
    const n = h.name.toLowerCase();
    if (n === "agent-of" || n === "agent-attribution" || n.startsWith("mailpact-")) required.add(n);
  }
  const fromDomain = domainOf(fromAddress);
  // With your mail server's results, only a signature that actually passed counts:
  // otherwise a broken (or made-up) signature listing the headers, next to a
  // different one that passed, would look like proof. header.b says which is which.
  const aligned = (auth?.dkim ?? []).filter((r) => r.domain !== undefined && relaxedAligned(r.domain, fromDomain));
  const passedB = aligned.filter((r) => r.result === "pass" && r.b).map((r) => r.b!);
  const anyFailed = aligned.some((r) => r.result !== "pass");
  const counts = (sig: DkimSignatureTags): boolean => {
    if (!auth) return true;
    if (passedB.length) return !!sig.b && passedB.some((b) => sig.b!.startsWith(b));
    return aligned.some((r) => r.result === "pass") && !anyFailed;
  };
  let best: DkimCoverage = { ok: false, missing: [...required] };
  for (const v of getHeaders(headers, "DKIM-Signature")) {
    const sig = parseDkimSignature(v);
    if (!sig.d || !relaxedAligned(sig.d, fromDomain) || !counts(sig)) continue;
    const missing = [...required].filter((r) => !sig.h.includes(r));
    if (missing.length < best.missing.length || best.domain === undefined) best = { ok: missing.length === 0, missing, domain: sig.d };
  }
  return best;
}

// ---------------------------------------------------------------------------
// Authentication-Results (RFC 8601)

export interface AuthResults {
  /** b: the first characters of the signature (header.b), which says which DKIM-Signature this result is for. */
  dkim: { result: string; domain?: string; b?: string }[];
  spf?: string;
  dmarc?: string;
}

/**
 * Read the Authentication-Results header added by YOUR OWN mail server. Headers
 * from any other authserv-id are ignored, because senders can forge them.
 */
export function readAuthenticationResults(headers: Header[], trustedAuthservId: string): AuthResults {
  const out: AuthResults = { dkim: [] };
  for (const raw of getHeaders(headers, "Authentication-Results")) {
    const value = raw.replace(/\([^)]*\)/g, " ");
    const [idPart, ...rest] = value.split(";");
    const authservId = (idPart ?? "").trim().split(/\s+/)[0]?.toLowerCase();
    if (authservId !== trustedAuthservId.toLowerCase()) continue;
    for (const clause of rest) {
      const m = /^\s*([a-z0-9-]+)\s*=\s*([a-z0-9-]+)(.*)$/i.exec(clause);
      if (!m) continue;
      const method = m[1]!.toLowerCase();
      const result = m[2]!.toLowerCase();
      const props = m[3] ?? "";
      if (method === "dkim") {
        // RFC 8601 lets servers report the signing domain as header.d or as
        // header.i (an identity like @example.com). Gmail and mailauth use header.i.
        const d = (/header\.d\s*=\s*([^\s;]+)/i.exec(props)?.[1] ?? /header\.i\s*=\s*[^\s;@]*@([^\s;]+)/i.exec(props)?.[1])?.toLowerCase();
        const b = /header\.b\s*=\s*"?([A-Za-z0-9+/=]+)"?/i.exec(props)?.[1];
        out.dkim.push({ result, ...(d ? { domain: d } : {}), ...(b ? { b } : {}) });
      } else if (method === "spf") out.spf = result;
      else if (method === "dmarc") out.dmarc = result;
    }
  }
  return out;
}

/** The sender passes Layer 4's base check: DMARC pass and an aligned DKIM pass. */
/**
 * Which Agent-of addresses a receiver may rely on (draft-chuang-agent-attribution-header-fields-01,
 * section 2.1): those whose domain aligns (DMARC relaxed) with the domain of a passing DKIM
 * signature. Others are only claims. Pass the results of YOUR OWN mail server.
 */
export function agentOfAlignment(agentOf: { address: string }[], auth: AuthResults): { aligned: string[]; unaligned: string[] } {
  const passing = auth.dkim.filter((d) => d.result === "pass" && d.domain).map((d) => d.domain!);
  const aligned: string[] = [];
  const unaligned: string[] = [];
  for (const a of agentOf) (passing.some((d) => relaxedAligned(d, domainOf(a.address))) ? aligned : unaligned).push(a.address);
  return { aligned, unaligned };
}

export function senderAuthenticated(auth: AuthResults, fromAddress: string): boolean {
  const fromDomain = domainOf(fromAddress);
  const alignedDkim = auth.dkim.some((d) => d.result === "pass" && d.domain !== undefined && relaxedAligned(d.domain, fromDomain));
  return auth.dmarc === "pass" && alignedDkim;
}
