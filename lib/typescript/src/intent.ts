/**
 * Layer 2: the Mailpact Intent object (JSON-LD, aligned with IETF structured email).
 */
import { randomUUID } from "node:crypto";
import { isAddrSpec } from "./address.js";

export const MAILPACT_VERSION = "0.1";
export const MAILPACT_CONTEXT = "https://w3id.org/mailpact/ns/0.1";

/** The v0.1 core intent catalog. */
export const CORE_INTENT_TYPES = [
  "info.share",
  "info.request",
  "action.request",
  "schedule.propose",
  "schedule.accept",
  "schedule.decline",
  "schedule.counter",
  "document.send",
  "task.status",
  "mailpact.ack",
  "mailpact.reject",
  "mailpact.stop",
] as const;

export type CoreIntentType = (typeof CORE_INTENT_TYPES)[number];

export type Requires = "none" | "human-approval";

export interface Intent {
  "@context": string;
  "@type": "Intent";
  mailpact: string;
  id: string;
  /** Intent type from the catalog or a reverse-domain extension. */
  type: string;
  summary: string;
  from: string;
  to: string[];
  /** RFC 3339 time. */
  created: string;
  data?: Record<string, unknown>;
  in_reply_to?: string | null;
  reply_types?: string[];
  requires?: Requires;
  expires?: string;
  [extra: string]: unknown;
}

export interface CreateIntentInput {
  type: string;
  summary: string;
  from: string;
  to: string[];
  data?: Record<string, unknown>;
  inReplyTo?: string | null;
  replyTypes?: string[];
  requires?: Requires;
  /** Date or RFC 3339 string. */
  expires?: Date | string;
  /** Defaults to a fresh urn:uuid. */
  id?: string;
  /** Defaults to now. */
  created?: Date | string;
}

/** RFC 3339 in UTC with second precision, e.g. 2026-12-08T14:02:00Z. */
export function rfc3339(d: Date): string {
  return d.toISOString().replace(/\.\d{3}Z$/, "Z");
}

function asTime(v: Date | string): string {
  return typeof v === "string" ? v : rfc3339(v);
}

/** Build an Intent with the fixed fields filled in. Field order matches the spec example. */
export function createIntent(input: CreateIntentInput): Intent {
  const intent: Intent = {
    "@context": MAILPACT_CONTEXT,
    "@type": "Intent",
    mailpact: MAILPACT_VERSION,
    id: input.id ?? `urn:uuid:${randomUUID()}`,
    type: input.type,
    summary: input.summary,
    from: input.from,
    to: [...input.to],
    created: asTime(input.created ?? new Date()),
  };
  if (input.data !== undefined) intent.data = input.data;
  if (input.inReplyTo !== undefined) intent.in_reply_to = input.inReplyTo;
  if (input.replyTypes !== undefined) intent.reply_types = input.replyTypes;
  if (input.requires !== undefined) intent.requires = input.requires;
  if (input.expires !== undefined) intent.expires = asTime(input.expires);
  const v = validateIntent(intent);
  if (!v.ok) throw new Error(`Invalid intent: ${v.errors.join("; ")}`);
  return intent;
}

const RFC3339 = /^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-]\d{2}:\d{2})$/;
const TYPE_RE = /^[a-z0-9][a-z0-9-]*(\.[a-z0-9][a-z0-9_-]*)+$/i;

export function isRfc3339(v: unknown): v is string {
  return typeof v === "string" && RFC3339.test(v) && !Number.isNaN(Date.parse(v));
}

export function isValidIntentType(t: unknown): t is string {
  return typeof t === "string" && TYPE_RE.test(t);
}

export interface ValidationResult {
  ok: boolean;
  errors: string[];
}

/** Check an object against the v0.1 Intent rules. Unknown extra fields are allowed. */
export function validateIntent(obj: unknown): ValidationResult {
  const errors: string[] = [];
  if (typeof obj !== "object" || obj === null || Array.isArray(obj)) return { ok: false, errors: ["intent must be a JSON object"] };
  const o = obj as Record<string, unknown>;
  if (o["@context"] !== MAILPACT_CONTEXT) errors.push(`@context must be exactly ${MAILPACT_CONTEXT}`);
  if (o["@type"] !== "Intent") errors.push("@type must be Intent");
  if (o.mailpact !== MAILPACT_VERSION) errors.push(`mailpact must be "${MAILPACT_VERSION}"`);
  if (typeof o.id !== "string" || o.id.trim() === "") errors.push("id must be a non-empty string");
  if (!isValidIntentType(o.type)) errors.push("type must be a dotted intent type such as schedule.propose");
  if (typeof o.summary !== "string" || o.summary.trim() === "") errors.push("summary must be a non-empty string");
  else if (/[\r\n]/.test(o.summary)) errors.push("summary must be one line");
  if (!isAddrSpec(o.from)) errors.push("from must be an email address");
  if (!Array.isArray(o.to) || o.to.length === 0 || !o.to.every(isAddrSpec)) errors.push("to must be a non-empty array of email addresses");
  if (!isRfc3339(o.created)) errors.push("created must be an RFC 3339 time");
  if (o.data !== undefined && (typeof o.data !== "object" || o.data === null || Array.isArray(o.data))) errors.push("data must be an object");
  if (o.in_reply_to !== undefined && o.in_reply_to !== null && typeof o.in_reply_to !== "string") errors.push("in_reply_to must be a string or null");
  if (o.reply_types !== undefined && (!Array.isArray(o.reply_types) || !o.reply_types.every(isValidIntentType)))
    errors.push("reply_types must be an array of intent types");
  if (o.requires !== undefined && o.requires !== "none" && o.requires !== "human-approval") errors.push('requires must be "none" or "human-approval"');
  if (o.expires !== undefined && !isRfc3339(o.expires)) errors.push("expires must be an RFC 3339 time");
  return { ok: errors.length === 0, errors };
}

/**
 * Extract the single Intent from a decoded JSON-LD value. The part may hold the
 * Intent itself, or a top-level object with "@context" and "@graph" in which
 * exactly one node is an Intent (other schema.org nodes, such as an Event, may sit beside it).
 */
export function extractIntent(json: unknown): { intent?: unknown; others: unknown[]; error?: string } {
  if (typeof json !== "object" || json === null || Array.isArray(json)) return { others: [], error: "JSON-LD part must be an object" };
  const o = json as Record<string, unknown>;
  if (!Array.isArray(o["@graph"])) return { intent: o, others: [] };
  if (o["@context"] !== MAILPACT_CONTEXT) return { others: [], error: `@context must be exactly ${MAILPACT_CONTEXT}` };
  const graph = o["@graph"] as unknown[];
  const intents = graph.filter((n) => typeof n === "object" && n !== null && (n as Record<string, unknown>)["@type"] === "Intent");
  if (intents.length !== 1) return { others: [], error: "@graph must hold exactly one Intent" };
  const others = graph.filter((n) => n !== intents[0]);
  // Nodes inside @graph inherit the top-level context.
  return { intent: { "@context": o["@context"], ...(intents[0] as object) }, others };
}

/** Does an intent type match a policy pattern such as "schedule.*", "*" or an exact type? */
export function typeMatches(pattern: string, type: string): boolean {
  if (pattern === "*") return true;
  if (pattern.endsWith(".*")) return type.startsWith(pattern.slice(0, -1));
  return pattern === type;
}

/**
 * The type a receiver should act as if it received. Types it does not recognize
 * are treated as info.share (spec Layer 2).
 */
export function effectiveType(type: string, recognized: readonly string[] = CORE_INTENT_TYPES): string {
  return recognized.some((p) => typeMatches(p, type)) ? type : "info.share";
}

/** Serialize an intent exactly as it will be signed and sent (UTF-8, 2-space JSON). */
export function serializeIntent(intent: Intent | Record<string, unknown>): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(intent, null, 2) + "\n");
}
