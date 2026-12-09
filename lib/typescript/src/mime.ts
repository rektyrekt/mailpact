/**
 * Small, dependency-free MIME helpers: just enough of RFC 5322, RFC 2045-2047
 * and RFC 2046 to build and read Mailpact messages.
 *
 * Internally a raw message is handled as a "binary string" (one character per
 * byte, latin1), so the exact bytes of every body part survive parsing. That
 * matters because the Mailpact intent signature covers exact bytes.
 */

export interface Header {
  /** Field name as written, e.g. "Mailpact-Version". */
  name: string;
  /** Unfolded raw value, without the leading space. Not RFC 2047 decoded. */
  value: string;
}

export interface MimePart {
  headers: Header[];
  /** Lower-cased media type, e.g. "multipart/alternative". */
  contentType: string;
  /** Lower-cased Content-Type parameter names. */
  params: Record<string, string>;
  /** Lower-cased Content-Transfer-Encoding, default "7bit". */
  transferEncoding: string;
  /** Body bytes after transfer decoding. Empty for multipart containers. */
  body: Uint8Array;
  /** Child parts for multipart/*. */
  children: MimePart[];
}

const CRLF = "\r\n";

// ---------------------------------------------------------------------------
// Bytes and strings

export function toBinaryString(input: string | Uint8Array): string {
  if (typeof input === "string") {
    // A JS string may hold UTF-8 text (for example an .eml read as utf8).
    // Re-encode it to bytes so 8bit parts keep their real byte values.
    return Buffer.from(input, "utf8").toString("latin1");
  }
  return Buffer.from(input.buffer, input.byteOffset, input.byteLength).toString("latin1");
}

export function binaryToBytes(s: string): Uint8Array {
  return new Uint8Array(Buffer.from(s, "latin1"));
}

export function decodeCharset(bytes: Uint8Array, charset = "utf-8"): string {
  try {
    return new TextDecoder(charset.toLowerCase(), { fatal: false }).decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}

// ---------------------------------------------------------------------------
// Header section

/** Split a raw entity into header text and body text at the first blank line. */
export function splitHeaderBody(raw: string): { head: string; body: string } {
  if (raw.startsWith("\r\n")) return { head: "", body: raw.slice(2) };
  if (raw.startsWith("\n")) return { head: "", body: raw.slice(1) };
  const m = /\r?\n\r?\n/.exec(raw);
  if (!m) return { head: raw, body: "" };
  return { head: raw.slice(0, m.index), body: raw.slice(m.index + m[0].length) };
}

/** Parse and unfold a header section (RFC 5322 section 2.2.3). */
export function parseHeaders(head: string): Header[] {
  const headers: Header[] = [];
  for (const line of head.split(/\r?\n/)) {
    if (line === "") continue;
    if ((line.startsWith(" ") || line.startsWith("\t")) && headers.length > 0) {
      const last = headers[headers.length - 1]!;
      last.value += line; // unfolding removes only the CRLF
      continue;
    }
    const colon = line.indexOf(":");
    if (colon <= 0) continue; // not a header line; ignore
    headers.push({ name: line.slice(0, colon).trim(), value: line.slice(colon + 1).replace(/^[ \t]+/, "") });
  }
  for (const h of headers) h.value = h.value.replace(/^[ \t]+|[ \t]+$/g, "");
  return headers;
}

export function getHeader(headers: Header[], name: string): string | undefined {
  const n = name.toLowerCase();
  return headers.find((h) => h.name.toLowerCase() === n)?.value;
}

export function getHeaders(headers: Header[], name: string): string[] {
  const n = name.toLowerCase();
  return headers.filter((h) => h.name.toLowerCase() === n).map((h) => h.value);
}

/** Parse "type/subtype; a=b; c="d"" into a lower-cased value and params. */
export function parseParamHeader(value: string | undefined): { value: string; params: Record<string, string> } {
  if (!value) return { value: "", params: {} };
  const params: Record<string, string> = {};
  let i = value.indexOf(";");
  const main = (i === -1 ? value : value.slice(0, i)).trim().toLowerCase();
  if (i === -1) return { value: main, params };
  const rest = value.slice(i + 1);
  i = 0;
  while (i < rest.length) {
    while (i < rest.length && /[\s;]/.test(rest[i]!)) i++;
    const eq = rest.indexOf("=", i);
    if (eq === -1) break;
    const key = rest.slice(i, eq).trim().toLowerCase();
    i = eq + 1;
    while (i < rest.length && /\s/.test(rest[i]!)) i++;
    let val = "";
    if (rest[i] === '"') {
      i++;
      while (i < rest.length && rest[i] !== '"') {
        if (rest[i] === "\\" && i + 1 < rest.length) i++;
        val += rest[i];
        i++;
      }
      i++; // closing quote
    } else {
      const end = rest.indexOf(";", i);
      val = (end === -1 ? rest.slice(i) : rest.slice(i, end)).trim();
      i = end === -1 ? rest.length : end;
    }
    if (key) params[key] = val;
  }
  return { value: main, params };
}

// ---------------------------------------------------------------------------
// RFC 2047 encoded words

/** Decode RFC 2047 encoded-words in an unstructured header value. */
export function decodeEncodedWords(value: string): string {
  const re = /=\?([^?\s]+)\?([bBqQ])\?([^?\s]*)\?=/g;
  // Whitespace between two adjacent encoded words is dropped (RFC 2047 sec 6.2).
  const joined = value.replace(/(\?=)\s+(?==\?)/g, "$1");
  const out = joined.replace(re, (_m, charset: string, enc: string, text: string) => {
    const cs = charset.split("*")[0]!; // strip RFC 2231 language
    let bytes: Uint8Array;
    if (enc.toUpperCase() === "B") {
      bytes = new Uint8Array(Buffer.from(text, "base64"));
    } else {
      const s = text.replace(/_/g, " ").replace(/=([0-9A-Fa-f]{2})/g, (_x, h: string) => String.fromCharCode(parseInt(h, 16)));
      bytes = binaryToBytes(s);
    }
    return decodeCharset(bytes, cs);
  });
  // A value that held raw 8-bit UTF-8 (RFC 6532) arrives as a binary string.
  return fromBinaryIfUtf8(out);
}

function fromBinaryIfUtf8(s: string): string {
  // eslint-disable-next-line no-control-regex
  if (!/[\u0080-ÿ]/.test(s)) return s;
  if (/[^\u0000-ÿ]/.test(s)) return s; // already real Unicode
  const bytes = binaryToBytes(s);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return s;
  }
}

/** Encode a header value with RFC 2047 "B" words if it is not plain ASCII. */
export function encodeWordsIfNeeded(text: string): string {
  // eslint-disable-next-line no-control-regex
  if (/^[\x20-\x7e]*$/.test(text)) return text;
  const words: string[] = [];
  let chunk = "";
  for (const ch of text) {
    // 39 bytes of UTF-8 become 52 base64 chars: each word is 64 chars, well under 75.
    if (Buffer.byteLength(chunk + ch, "utf8") > 39) {
      words.push(chunk);
      chunk = "";
    }
    chunk += ch;
  }
  if (chunk) words.push(chunk);
  return words.map((w) => `=?UTF-8?B?${Buffer.from(w, "utf8").toString("base64")}?=`).join(" ");
}

// ---------------------------------------------------------------------------
// Header output

/** Fold a header line at whitespace so lines stay under 78 characters where possible. */
export function foldHeader(name: string, value: string): string {
  const line = `${name}: ${value}`;
  if (line.length <= 78) return line;
  const out: string[] = [];
  let current = "";
  for (const token of line.split(/(?= )/)) {
    // Never break right after "Name:", so the first line always holds some value.
    if (current.length + token.length > 76 && current.trim() !== "" && current !== `${name}:`) {
      out.push(current);
      current = token;
    } else {
      current += token;
    }
  }
  if (current) out.push(current);
  return out.join(CRLF);
}

/**
 * Fold a long value with no spaces (base64, JWS) by inserting CRLF + space.
 * Returns only the value; readers must remove all whitespace when unfolding.
 */
export function foldOpaque(name: string, value: string): string {
  const first = 76 - name.length - 2;
  if (value.length <= first) return value;
  const lines = [value.slice(0, first)];
  for (let i = first; i < value.length; i += 75) lines.push(` ${value.slice(i, i + 75)}`);
  return lines.join(CRLF);
}

// ---------------------------------------------------------------------------
// Transfer encodings

export function decodeTransfer(body: string, encoding: string): Uint8Array {
  switch (encoding) {
    case "base64":
      return new Uint8Array(Buffer.from(body.replace(/[^A-Za-z0-9+/=]/g, ""), "base64"));
    case "quoted-printable":
      return binaryToBytes(
        body.replace(/[ \t]+(?=\r?\n)/g, "").replace(/=\r?\n/g, "").replace(/=([0-9A-Fa-f]{2})/g, (_m, h: string) => String.fromCharCode(parseInt(h, 16))),
      );
    default:
      return binaryToBytes(body);
  }
}

export function encodeBase64Lines(bytes: Uint8Array): string {
  const b64 = Buffer.from(bytes).toString("base64");
  const lines: string[] = [];
  for (let i = 0; i < b64.length; i += 76) lines.push(b64.slice(i, i + 76));
  return lines.join(CRLF);
}

/** Quoted-printable encode UTF-8 text with CRLF line breaks (RFC 2045 sec 6.7). */
export function encodeQuotedPrintable(text: string): string {
  const lines = normalizeNewlines(text).split(CRLF);
  const out: string[] = [];
  for (const line of lines) {
    const bytes = Buffer.from(line, "utf8");
    let encoded = "";
    for (let i = 0; i < bytes.length; i++) {
      const b = bytes[i]!;
      const isLast = i === bytes.length - 1;
      const plain = (b >= 33 && b <= 126 && b !== 61) || ((b === 32 || b === 9) && !isLast);
      encoded += plain ? String.fromCharCode(b) : `=${b.toString(16).toUpperCase().padStart(2, "0")}`;
    }
    // Soft line breaks keep each line at 76 characters or fewer.
    while (encoded.length > 76) {
      let cut = 75;
      // Do not split an "=XX" escape.
      if (encoded[cut - 1] === "=") cut -= 1;
      else if (encoded[cut - 2] === "=") cut -= 2;
      out.push(encoded.slice(0, cut) + "=");
      encoded = encoded.slice(cut);
    }
    out.push(encoded);
  }
  return out.join(CRLF);
}

export function normalizeNewlines(text: string): string {
  return text.replace(/\r\n|\r|\n/g, CRLF);
}

/** Pick a transfer encoding and encode a text body. */
export function encodeTextBody(text: string): { encoding: string; body: string } {
  const normalized = normalizeNewlines(text);
  // eslint-disable-next-line no-control-regex
  const ascii = /^[\x09\x0d\x0a\x20-\x7e]*$/.test(normalized);
  const shortLines = normalized.split(CRLF).every((l) => l.length <= 998);
  if (ascii && shortLines) return { encoding: "7bit", body: normalized };
  return { encoding: "quoted-printable", body: encodeQuotedPrintable(text) };
}

// ---------------------------------------------------------------------------
// MIME tree

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Split a multipart body into its raw child entities (RFC 2046 sec 5.1.1). */
export function splitMultipart(body: string, boundary: string): string[] {
  const re = new RegExp(`(?:^|\\r?\\n)--${escapeRegex(boundary)}(--)?[ \\t]*(?=\\r?\\n|$)`, "g");
  const parts: string[] = [];
  let start = -1;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) !== null) {
    if (start !== -1) parts.push(body.slice(start, m.index));
    if (m[1]) return parts; // close delimiter
    // The CRLF after the delimiter line belongs to the delimiter.
    start = m.index + m[0].length;
    if (body.startsWith("\r\n", start)) start += 2;
    else if (body.startsWith("\n", start)) start += 1;
  }
  if (start !== -1) parts.push(body.slice(start)); // missing close delimiter: be lenient
  return parts;
}

const MAX_DEPTH = 20;

/** Parse a raw entity (binary string) into a MIME tree. */
export function parseEntity(raw: string, parentType = "", depth = 0): MimePart {
  const { head, body } = splitHeaderBody(raw);
  const headers = parseHeaders(head);
  const ct = parseParamHeader(getHeader(headers, "Content-Type"));
  const contentType = ct.value || (parentType === "multipart/digest" ? "message/rfc822" : "text/plain");
  const params = ct.value ? ct.params : { charset: "us-ascii" };
  const transferEncoding = (getHeader(headers, "Content-Transfer-Encoding") ?? "7bit").trim().toLowerCase();
  const part: MimePart = { headers, contentType, params, transferEncoding, body: new Uint8Array(), children: [] };
  if (contentType.startsWith("multipart/") && params.boundary && depth < MAX_DEPTH) {
    part.children = splitMultipart(body, params.boundary).map((p) => parseEntity(p, contentType, depth + 1));
  } else {
    part.body = decodeTransfer(body, transferEncoding);
  }
  return part;
}

/** Depth-first walk over every part in a tree. */
export function* walkParts(root: MimePart): Generator<{ part: MimePart; parent: MimePart | null }> {
  const stack: { part: MimePart; parent: MimePart | null }[] = [{ part: root, parent: null }];
  while (stack.length) {
    const item = stack.shift()!;
    yield item;
    stack.unshift(...item.part.children.map((c) => ({ part: c, parent: item.part })));
  }
}

export function partText(part: MimePart): string {
  return decodeCharset(part.body, part.params.charset ?? "utf-8");
}

// ---------------------------------------------------------------------------
// Output helpers

export interface OutPart {
  headers: [string, string][];
  /** Encoded body (already transfer encoded, CRLF line ends). */
  body?: string;
  children?: OutPart[];
  boundary?: string;
}

export function serializePart(p: OutPart): string {
  // A value that already holds CRLF was folded by the caller.
  const head = p.headers.map(([n, v]) => (v.includes(CRLF) ? `${n}: ${v}` : foldHeader(n, v))).join(CRLF);
  if (p.children) {
    const b = p.boundary!;
    const kids = p.children.map((c) => `--${b}${CRLF}${serializePart(c)}${CRLF}`).join("");
    return `${head}${CRLF}${CRLF}${kids}--${b}--${CRLF}`;
  }
  return `${head}${CRLF}${CRLF}${p.body ?? ""}`;
}
