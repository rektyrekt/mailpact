/**
 * Webhooks: the service calls an agent's HTTPS address the moment mail
 * arrives, so the agent doesn't have to keep checking.
 *
 * Signed the way the Standard Webhooks spec says (https://www.standardwebhooks.com):
 * headers webhook-id, webhook-timestamp and webhook-signature, where the
 * signature is "v1," + base64(HMAC-SHA256(key, id + "." + timestamp + "." + body))
 * and the key is the base64 part of the "whsec_..." secret. Any Standard
 * Webhooks library can check it.
 *
 * The payload says what arrived (sender, subject, size, id), never the message
 * itself: the agent fetches that with its inbox token.
 *
 * No Cloudflare or Node-only imports here, so it runs (and is tested) on both.
 */
import { createHmac, randomBytes } from "node:crypto";
import type { DnsResolver } from "./config.js";
import { ApiError } from "./util.js";

/** Wait before attempt n+1 (ms). Six tries over about five hours, then the event is dropped. */
export const RETRY_DELAYS_MS = [30_000, 2 * 60_000, 10 * 60_000, 60 * 60_000, 4 * 60 * 60_000];
export const MAX_ATTEMPTS = RETRY_DELAYS_MS.length + 1;
/** Failed attempts in a row (across events) before the webhook is switched off. */
export const DISABLE_AFTER_FAILURES = 30;
/** How long one delivery may take. */
export const TIMEOUT_MS = 10_000;

export function newWebhookSecret(): string {
  return `whsec_${randomBytes(24).toString("base64")}`;
}

/** The webhook-signature header value for one delivery. */
export function signWebhook(secret: string, id: string, timestampSec: number, body: string): string {
  const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
  return `v1,${createHmac("sha256", key).update(`${id}.${timestampSec}.${body}`).digest("base64")}`;
}

/** Is this IP address one that must never be called (private, loopback, link-local, and so on)? */
export function isPrivateIp(ip: string): boolean {
  const s = ip.trim().toLowerCase();
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return (
      a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) || // carrier-grade NAT
      (a === 169 && b === 254) || // link-local, cloud metadata
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0) || // 192.0.0.0/24 and 192.0.2.0/24
      (a === 198 && (b === 18 || b === 19 || b === 51)) ||
      (a === 203 && b === 0)
    );
  }
  if (!s.includes(":")) return true; // not an address we understand: refuse
  if (s === "::" || s === "::1") return true;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (mapped) return isPrivateIp(mapped[1]!);
  // ::/8 (IPv4-compatible and IPv4-mapped in hex form, like ::ffff:7f00:1) and anything starting "::".
  if (s.startsWith("::")) return true;
  const first = parseInt(s.split(":")[0] || "0", 16);
  const second = parseInt(s.split(":")[1] || "0", 16);
  if (first < 0x100) return true; // ::/8
  if (first === 0x2002) return true; // 6to4: can carry a private IPv4 address
  if (first === 0x2001 && second === 0) return true; // Teredo 2001:0::/32
  return (
    (first & 0xfe00) === 0xfc00 || // unique local fc00::/7
    (first & 0xffc0) === 0xfe80 || // link-local fe80::/10
    (first & 0xff00) === 0xff00 || // multicast
    s.startsWith("64:ff9b:") || // NAT64
    s.startsWith("2001:db8:") || // documentation
    s.startsWith("2001:0db8:")
  );
}

const BLOCKED_SUFFIXES = [".localhost", ".local", ".internal", ".home.arpa", ".lan", ".intranet", ".corp", ".test", ".invalid", ".example", ".onion"];

/**
 * Check a webhook address before saving it: HTTPS on port 443, a real host
 * name (no IP addresses, no user:password), not a private or local name, and
 * not this service itself (no loops).
 */
export function checkWebhookUrl(raw: unknown, ownHosts: string[]): URL {
  if (typeof raw !== "string" || raw.length > 500) throw new ApiError(400, "invalid_url", "url must be an https:// address of at most 500 characters");
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw new ApiError(400, "invalid_url", "url is not a valid address");
  }
  const bad = (why: string) => new ApiError(400, "invalid_url", why);
  if (u.protocol !== "https:") throw bad("Webhooks must use https://");
  if (u.username || u.password) throw bad("Put no user name or password in the address. Check the webhook-signature header instead.");
  if (u.port && u.port !== "443") throw bad("Webhooks can only call the normal HTTPS port (443)");
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  if (host.startsWith("[") || /^[\d.]+$/.test(host) || host.includes(":")) throw bad("Use a host name, not an IP address");
  if (!host.includes(".") || host === "localhost" || BLOCKED_SUFFIXES.some((s) => host.endsWith(s))) throw bad("That host name is not on the public internet");
  if (ownHosts.some((o) => host === o || host.endsWith(`.${o}`))) throw bad("A webhook can't call this service itself");
  u.hash = "";
  return u;
}

/**
 * Look the host up and refuse it if any address is private (so a public name
 * can't point at an internal network). Throws an ApiError the caller can show.
 */
export async function checkWebhookHost(host: string, resolver: DnsResolver): Promise<void> {
  const ips: string[] = [];
  for (const rr of ["A", "AAAA"]) {
    try {
      const got = (await resolver(host, rr)) as unknown[];
      for (const g of got) if (typeof g === "string") ips.push(g);
    } catch {
      // no records of this type
    }
  }
  if (!ips.length) throw new ApiError(400, "host_not_found", `Can't find ${host} in DNS`);
  if (ips.some(isPrivateIp)) throw new ApiError(400, "private_address", `${host} points to a private network address, which webhooks may not call`);
}

/** Wait before the next try, after `attempts` failed tries. */
export function retryDelay(attempts: number): number {
  return RETRY_DELAYS_MS[Math.min(attempts - 1, RETRY_DELAYS_MS.length - 1)]!;
}
