import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";

export function newId(prefix: string): string {
  return `${prefix}_${randomBytes(12).toString("base64url")}`;
}

/** A secret shown to the user once. The prefix tells people what kind of secret it is. */
export function newSecret(prefix: "mps_acct" | "mps_inbox"): string {
  return `${prefix}_${randomBytes(32).toString("base64url")}`;
}

export function sha256(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

/** Six-digit code for confirming the owner's email address. */
export function newCode(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, "0");
}

export function sameSecret(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** UTC calendar day, e.g. "2026-12-09". Daily limits reset at midnight UTC. */
export function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** Milliseconds until the next UTC midnight. */
export function nextReset(ms: number): string {
  const d = new Date(ms);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1)).toISOString();
}

/**
 * Local parts people may choose: letters, digits and . _ - +, 1 to 64 characters,
 * starting and ending with a letter or digit, no "..". Stored lower-case.
 */
export function validLocalPart(s: string): boolean {
  return /^[a-z0-9](?:[a-z0-9._+-]{0,62}[a-z0-9])?$/.test(s) && !s.includes("..");
}

/** A plain DNS domain name (ASCII; IDNs must be given in xn-- form). */
export function validDomain(s: string): boolean {
  if (s.length > 253) return false;
  const labels = s.split(".");
  if (labels.length < 2) return false;
  return labels.every((l) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(l)) && !/^\d+$/.test(labels[labels.length - 1]!);
}

export function isEmail(s: unknown): s is string {
  return typeof s === "string" && s.length <= 254 && /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[^\s@<>()",;:]+$/.test(s);
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

/**
 * The part of an IP address that one person or network controls, for per-IP
 * limits: the whole address for IPv4, the first 64 bits (a "/64", what one home
 * or server usually gets) for IPv6. Without this, one IPv6 user could rotate
 * through billions of addresses and dodge every per-IP limit.
 */
export function ipBucket(ip: string): string {
  if (!ip.includes(":")) return ip;
  const [head = "", tail = ""] = ip.toLowerCase().split("::");
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const groups = ip.includes("::") ? [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t] : h;
  return `${groups
    .slice(0, 4)
    .map((g) => (parseInt(g, 16) || 0).toString(16))
    .join(":")}::/64`;
}

/** UTC day n days before this moment, e.g. for "the last 30 days". */
export function utcDayMinus(ms: number, days: number): string {
  return utcDay(ms - days * 86_400_000);
}
