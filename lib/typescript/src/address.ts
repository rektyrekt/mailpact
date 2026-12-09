/**
 * Email address helpers (RFC 5322 sec 3.4), kept small on purpose.
 */
import { decodeEncodedWords, encodeWordsIfNeeded } from "./mime.js";

export interface Address {
  /** Display name, if any, already RFC 2047 decoded. */
  name?: string;
  /** The bare addr-spec, e.g. "dana@acme.example". */
  address: string;
}

export type AddressInput = string | Address;

/** Parse an address list such as `Dana <dana@acme.example>, "Lee, Sam" <sam@x.example>`. */
export function parseAddressList(value: string | undefined): Address[] {
  if (!value) return [];
  const out: Address[] = [];
  // Remove comments (simple, non-nested) outside quotes, then split on commas
  // that are outside quotes and angle brackets. Group syntax "name: a, b;" is flattened.
  let buf = "";
  let inQuote = false;
  let inAngle = false;
  let depth = 0;
  const flush = () => {
    const a = parseOne(buf);
    if (a) out.push(a);
    buf = "";
  };
  for (let i = 0; i < value.length; i++) {
    const c = value[i]!;
    if (inQuote) {
      buf += c;
      if (c === "\\" && i + 1 < value.length) buf += value[++i];
      else if (c === '"') inQuote = false;
      continue;
    }
    if (depth > 0) {
      if (c === "(") depth++;
      else if (c === ")") depth--;
      continue;
    }
    if (c === "(") {
      depth = 1;
      continue;
    }
    if (c === '"') inQuote = true;
    else if (c === "<") inAngle = true;
    else if (c === ">") inAngle = false;
    else if (!inAngle && c === ":") {
      buf = ""; // group display name
      continue;
    } else if (!inAngle && (c === "," || c === ";")) {
      flush();
      continue;
    }
    buf += c;
  }
  flush();
  return out;
}

function parseOne(s: string): Address | null {
  const t = s.trim();
  if (!t) return null;
  const m = /^(.*)<([^>]*)>\s*$/.exec(t);
  if (m) {
    const address = m[2]!.trim();
    let name = m[1]!.trim();
    if (name.startsWith('"') && name.endsWith('"')) name = name.slice(1, -1).replace(/\\(.)/g, "$1");
    name = decodeEncodedWords(name).trim();
    return name ? { name, address } : { address };
  }
  return { address: t };
}

export function toAddress(a: AddressInput): Address {
  if (typeof a !== "string") return a;
  return parseAddressList(a)[0] ?? { address: a };
}

/** Format an address for a header, quoting or encoding the display name as needed. */
export function formatAddress(a: AddressInput): string {
  const addr = toAddress(a);
  if (!addr.name) return addr.address;
  let name = addr.name;
  // eslint-disable-next-line no-control-regex
  if (!/^[\x20-\x7e]*$/.test(name)) name = encodeWordsIfNeeded(name);
  else if (!/^[A-Za-z0-9!#$%&'*+\-/=?^_`{|}~ ]*$/.test(name)) name = `"${name.replace(/(["\\])/g, "\\$1")}"`;
  return `${name} <${addr.address}>`;
}

export function formatAddressList(list: AddressInput[]): string {
  return list.map(formatAddress).join(", ");
}

/**
 * Compare two addresses. Domains are case-insensitive by definition; local parts
 * are compared case-insensitively too, as nearly every mail system does.
 */
export function sameAddress(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

export function domainOf(address: string): string {
  const at = address.lastIndexOf("@");
  return at === -1 ? "" : address.slice(at + 1).toLowerCase().replace(/\.$/, "");
}

/** A deliberately loose addr-spec check: something@domain.with.dot or a single label. */
export function isAddrSpec(s: unknown): s is string {
  return typeof s === "string" && /^[^\s@<>()",;]+@[^\s@<>()",;]+$/.test(s);
}
