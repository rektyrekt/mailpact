/**
 * Build and read whole Mailpact messages.
 */
import { createHash, randomUUID } from "node:crypto";
import {
  type Address,
  type AddressInput,
  domainOf,
  formatAddressList,
  parseAddressList,
  sameAddress,
  toAddress,
} from "./address.js";
import { type Autonomy, type Disclosure, MAX_HOPS, dkimHeadersToSign, encodeAgentAttribution, readDisclosure } from "./headers.js";
import { type Intent, MAILPACT_VERSION, effectiveType, extractIntent, serializeIntent, validateIntent } from "./intent.js";
import {
  type Header,
  type MimePart,
  type OutPart,
  decodeEncodedWords,
  encodeBase64Lines,
  encodeTextBody,
  encodeWordsIfNeeded,
  foldOpaque,
  getHeader,
  parseEntity,
  parseHeaders,
  parseParamHeader,
  partText,
  serializePart,
  splitHeaderBody,
  toBinaryString,
  walkParts,
} from "./mime.js";
import { type CalendarInfo, parseCalendar } from "./calendar.js";
import { type KeyResolver, type MailpactKeysFile, type SignatureResult, type SigningKey, signIntent, verifyIntentSignature } from "./signature.js";

export interface Attachment {
  filename?: string;
  /** Full media type with parameters, e.g. "text/calendar; method=REQUEST". */
  contentType: string;
  content: Uint8Array | string;
  /** "attachment" (default) or "inline". */
  disposition?: "attachment" | "inline";
}

export interface ComposeOptions {
  from: AddressInput;
  to: AddressInput[];
  cc?: AddressInput[];
  subject: string;
  /** Responsible humans (Agent-of). Required. */
  agentOf: AddressInput[];
  /** Optional machine-readable attribution JSON (Agent-attribution). */
  agentAttribution?: unknown;
  autonomy: Autonomy;
  /** Plain-text body a person reads. */
  text: string;
  html?: string;
  /**
   * Disclosure line added to the end of the body. true (default) adds the
   * standard line; a string replaces it; false adds none (only if your text has one).
   */
  disclosureLine?: boolean | string;
  /** Intent to carry (Mailpact-Structured). Requires `signingKey` unless `allowUnsigned`. */
  intent?: Intent;
  signingKey?: SigningKey;
  /** For tests and demos only: send an intent without Mailpact-Signature. */
  allowUnsigned?: boolean;
  /** Mailpact-Hops. Omit on new messages (means 0); automated replies use composeReply. */
  hops?: number;
  /** Defaults to auto-replied when hops > 0, else auto-generated. */
  autoSubmitted?: "auto-generated" | "auto-replied" | "no";
  aiProcessingPreference?: string;
  /** List-Unsubscribe targets: mailto is an address or a mailto: URI; oneClick adds List-Unsubscribe-Post (RFC 8058). */
  listUnsubscribe?: { mailto?: string; https?: string; oneClick?: boolean };
  attachments?: Attachment[];
  /**
   * A calendar invite or answer (from buildInvite / buildInviteResponse). It is added
   * as a text/calendar part next to the text, which makes mail apps show their
   * invite buttons, and as an invite.ics attachment for apps that look there.
   */
  calendar?: { method: string; ics: string };
  date?: Date;
  messageId?: string;
  inReplyTo?: string;
  references?: string[];
  /** Extra header fields, added as given. */
  extraHeaders?: [string, string][];
}

export interface ComposedMessage {
  /** The full RFC 5322 message with CRLF line endings. */
  raw: string;
  messageId: string;
  /** Exact bytes of the intent part, as signed. */
  intentBytes?: Uint8Array;
  /** Header names your DKIM signer must cover (h= tag). */
  dkimHeaders: string[];
}

function defaultDisclosureLine(agentOf: Address[]): string {
  const who = agentOf.map((a) => (a.name ? `${a.name} (${a.address})` : a.address)).join(", ");
  return `-- Sent by an AI agent on behalf of ${who}.\n   Reply STOP to stop messages from this agent.`;
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/**
 * The filename parameter of Content-Disposition. Plain ASCII names are quoted;
 * other names use RFC 2231 (filename*=UTF-8''...) plus an ASCII fallback.
 */
export function filenameParam(name: string): string {
  // eslint-disable-next-line no-control-regex
  const clean = name.replace(/[\u0000-\u001f\u007f]/g, "_");
  const ascii = clean.replace(/["\\]/g, "_");
  if (/^[\x20-\x7e]*$/.test(ascii)) return `filename="${ascii}"`;
  const fallback = ascii.replace(/[^\x20-\x7e]/g, "_");
  const encoded = Array.from(Buffer.from(clean, "utf8"))
    .map((b) => (/[A-Za-z0-9!#$&+.^_`|~-]/.test(String.fromCharCode(b)) ? String.fromCharCode(b) : `%${b.toString(16).toUpperCase().padStart(2, "0")}`))
    .join("");
  if (encoded.length <= 60) return `filename="${fallback}"; filename*=UTF-8''${encoded}`;
  // Long names are split into numbered pieces (RFC 2231 section 3), so header lines stay short.
  const pieces: string[] = [];
  for (let i = 0; i < encoded.length; ) {
    let end = Math.min(i + 60, encoded.length);
    // Never split a %XX escape.
    if (encoded[end - 1] === "%") end -= 1;
    else if (encoded[end - 2] === "%") end -= 2;
    pieces.push(encoded.slice(i, end));
    i = end;
  }
  return [`filename="${fallback}"`, ...pieces.map((p, n) => `filename*${n}*=${n === 0 ? "UTF-8''" : ""}${p}`)].join("; ");
}

/** The file name from Content-Disposition / Content-Type parameters, RFC 2231 forms included. */
function paramFilename(params: Record<string, string>, base: string): string | undefined {
  const decode = (v: string): string | undefined => {
    const m = /^([^']*)'[^']*'(.*)$/.exec(v);
    const charset = m ? m[1] || "utf-8" : "utf-8";
    const text = m ? m[2]! : v;
    try {
      const bytes = new Uint8Array(Buffer.from(text.replace(/%([0-9A-Fa-f]{2})/g, (_x, h: string) => String.fromCharCode(parseInt(h, 16))), "latin1"));
      return new TextDecoder(charset.toLowerCase(), { fatal: false }).decode(bytes);
    } catch {
      return undefined;
    }
  };
  if (params[`${base}*`] !== undefined) return decode(params[`${base}*`]!);
  if (params[`${base}*0*`] !== undefined || params[`${base}*0`] !== undefined) {
    let joined = "";
    let encoded = false;
    for (let n = 0; n < 100; n++) {
      const enc = params[`${base}*${n}*`];
      const plain = params[`${base}*${n}`];
      if (enc === undefined && plain === undefined) break;
      if (enc !== undefined) encoded = true;
      // Only encoded pieces are %-escaped; plain pieces are escaped here so one decode handles both.
      joined += enc ?? plain!.replace(/%/g, "%25");
    }
    return encoded ? decode(joined) : decode(`utf-8''${joined}`);
  }
  return params[base];
}

function rfc5322Date(d: Date): string {
  const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const p = (n: number) => String(n).padStart(2, "0");
  return `${days[d.getUTCDay()]}, ${p(d.getUTCDate())} ${months[d.getUTCMonth()]} ${d.getUTCFullYear()} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} +0000`;
}

/** Boundaries derive from the Message-ID, so the same input always gives the same output. */
function newBoundary(tag: string, messageId: string): string {
  return `mp-${tag}-${createHash("sha256").update(messageId).digest("hex").slice(0, 16)}`;
}

function textPart(contentType: string, text: string): OutPart {
  const enc = encodeTextBody(text);
  const headers: [string, string][] = [["Content-Type", `${contentType}; charset=utf-8`]];
  if (enc.encoding !== "7bit") headers.push(["Content-Transfer-Encoding", enc.encoding]);
  return { headers, body: enc.body };
}

/** Build a complete Mailpact message. Signs the intent when one is given. */
export async function composeMessage(opts: ComposeOptions): Promise<ComposedMessage> {
  const from = toAddress(opts.from);
  const to = opts.to.map(toAddress);
  const cc = (opts.cc ?? []).map(toAddress);
  const agentOf = opts.agentOf.map(toAddress);
  if (agentOf.length === 0) throw new Error("agentOf must name at least one responsible human");
  if (opts.hops !== undefined && (!Number.isInteger(opts.hops) || opts.hops < 0)) throw new Error("hops must be a whole number");

  let intentBytes: Uint8Array | undefined;
  let signature: string | undefined;
  if (opts.intent) {
    const v = validateIntent(opts.intent);
    if (!v.ok) throw new Error(`Invalid intent: ${v.errors.join("; ")}`);
    if (!sameAddress(opts.intent.from, from.address)) throw new Error("intent.from must match the From address");
    const recipients = [...to, ...cc].map((a) => a.address);
    for (const r of opts.intent.to) {
      if (!recipients.some((x) => sameAddress(x, r))) throw new Error(`intent.to lists ${r}, who is not a recipient`);
    }
    intentBytes = serializeIntent(opts.intent);
    if (opts.signingKey) signature = await signIntent(intentBytes, opts.signingKey);
    else if (!opts.allowUnsigned) throw new Error("Mailpact-Structured messages must be signed: pass signingKey");
  }

  const date = opts.date ?? new Date();
  const messageId = opts.messageId ?? `<${randomUUID()}@${domainOf(from.address) || "localhost"}>`;
  const autoSubmitted = opts.autoSubmitted ?? ((opts.hops ?? 0) > 0 ? "auto-replied" : "auto-generated");

  const headers: [string, string][] = [
    ["From", formatAddressList([from])],
    ["To", formatAddressList(to)],
  ];
  if (cc.length) headers.push(["Cc", formatAddressList(cc)]);
  headers.push(["Subject", encodeWordsIfNeeded(opts.subject)], ["Date", rfc5322Date(date)], ["Message-ID", messageId]);
  if (opts.inReplyTo) headers.push(["In-Reply-To", opts.inReplyTo]);
  if (opts.references?.length) headers.push(["References", opts.references.join(" ")]);
  headers.push(["Agent-of", formatAddressList(agentOf)]);
  if (opts.agentAttribution !== undefined) {
    headers.push(["Agent-attribution", foldOpaque("Agent-attribution", encodeAgentAttribution(opts.agentAttribution))]);
  }
  headers.push(["Mailpact-Version", MAILPACT_VERSION], ["Mailpact-Autonomy", opts.autonomy]);
  if (opts.hops !== undefined) headers.push(["Mailpact-Hops", String(opts.hops)]);
  headers.push(["Auto-Submitted", autoSubmitted]);
  if (opts.aiProcessingPreference) headers.push(["AI-Processing-Preference", opts.aiProcessingPreference]);
  if (signature) headers.push(["Mailpact-Signature", foldOpaque("Mailpact-Signature", signature)]);
  if (opts.listUnsubscribe) {
    const targets: string[] = [];
    const mailto = opts.listUnsubscribe.mailto;
    // RFC 2369 wants a URI: a bare address gets its mailto: scheme.
    if (mailto) targets.push(`<${/^mailto:/i.test(mailto) ? mailto : `mailto:${mailto}`}>`);
    if (opts.listUnsubscribe.https) targets.push(`<${opts.listUnsubscribe.https}>`);
    if (targets.length) headers.push(["List-Unsubscribe", targets.join(", ")]);
    if (opts.listUnsubscribe.oneClick && opts.listUnsubscribe.https) headers.push(["List-Unsubscribe-Post", "List-Unsubscribe=One-Click"]);
  }
  for (const h of opts.extraHeaders ?? []) headers.push(h);
  headers.push(["MIME-Version", "1.0"]);

  // Human body, with the disclosure line.
  const line = opts.disclosureLine === false ? "" : typeof opts.disclosureLine === "string" ? opts.disclosureLine : defaultDisclosureLine(agentOf);
  const text = line ? `${opts.text.replace(/\s+$/, "")}\n\n${line}\n` : opts.text;
  const alternatives: OutPart[] = [textPart("text/plain", text)];
  if (opts.html !== undefined) {
    const html = line ? `${opts.html}\n<p style="color:#666;font-size:small">${escapeHtml(line.replace(/^--\s*/, "")).replace(/\n\s*/g, "<br>")}</p>` : opts.html;
    alternatives.push(textPart("text/html", html));
  }
  if (opts.calendar) {
    if (!/^[A-Z-]+$/.test(opts.calendar.method)) throw new Error("calendar.method must be an iTIP method such as REQUEST or REPLY");
    if (!new RegExp(`^METHOD:${opts.calendar.method}\\r?$`, "m").test(opts.calendar.ics)) throw new Error("calendar.method must match the METHOD line of calendar.ics");
    alternatives.push(textPart(`text/calendar; method=${opts.calendar.method}`, opts.calendar.ics));
  }
  if (intentBytes) {
    // base64 keeps the signed bytes exact through any relay that rewrites line endings.
    alternatives.push({
      headers: [
        ["Content-Type", "application/ld+json; charset=utf-8"],
        ["Content-Purpose", "Machine-readable"],
        ["Content-Transfer-Encoding", "base64"],
      ],
      body: encodeBase64Lines(intentBytes),
    });
  }

  let body: OutPart;
  if (alternatives.length === 1) body = alternatives[0]!;
  else {
    const b = newBoundary("alt", messageId);
    body = { headers: [["Content-Type", `multipart/alternative; boundary="${b}"`]], children: alternatives, boundary: b };
  }
  const files: Attachment[] = [...(opts.attachments ?? [])];
  if (opts.calendar) {
    const name = opts.calendar.method === "REQUEST" ? "invite.ics" : `${opts.calendar.method.toLowerCase()}.ics`;
    files.push({ filename: name, contentType: `application/ics; name="${name}"`, content: opts.calendar.ics });
  }
  if (files.length) {
    const b = newBoundary("mix", messageId);
    const atts: OutPart[] = files.map((a) => {
      const bytes = typeof a.content === "string" ? new TextEncoder().encode(a.content) : a.content;
      const disp = a.disposition ?? "attachment";
      if (/[\r\n]/.test(a.contentType)) throw new Error("attachment contentType must be one line");
      const h: [string, string][] = [
        ["Content-Type", a.contentType],
        ["Content-Disposition", a.filename ? `${disp}; ${filenameParam(a.filename)}` : disp],
        ["Content-Transfer-Encoding", "base64"],
      ];
      return { headers: h, body: encodeBase64Lines(bytes) };
    });
    body = { headers: [["Content-Type", `multipart/mixed; boundary="${b}"`]], children: [body, ...atts], boundary: b };
  }

  const top: OutPart = { ...body, headers: [...headers, ...body.headers] };
  const raw = serializePart(top);
  const parsedHeaders = parseHeaders(splitHeaderBody(raw).head);
  return { raw, messageId, ...(intentBytes ? { intentBytes } : {}), dkimHeaders: dkimHeadersToSign(parsedHeaders) };
}

// ---------------------------------------------------------------------------
// Parsing

export type ConformanceLevel = "none" | "disclose" | "structured";

export interface IntentPart {
  /** Exact bytes after transfer decoding: what the signature covers. */
  bytes: Uint8Array;
  contentType: string;
  /** True when the part sits in a multipart/alternative next to a human body. */
  inAlternative: boolean;
}

export interface ParsedMessage {
  headers: Header[];
  from?: Address;
  to: Address[];
  cc: Address[];
  subject?: string;
  date?: string;
  messageId?: string;
  inReplyTo?: string;
  references: string[];
  /** Reply-To addresses, when the sender asked for answers to go elsewhere. */
  replyTo: Address[];
  /** One id shared by every message in a conversation: the first Message-ID in References. */
  threadId?: string;
  /** A calendar invite, answer or cancellation in the message (text/calendar or a .ics file). */
  calendar?: CalendarInfo;
  disclosure: Disclosure;
  /** Plain-text human body (first text/plain that is not an attachment). */
  text?: string;
  html?: string;
  /** The application/ld+json part marked Content-Purpose: Machine-readable. Not parsed yet. */
  intentPart?: IntentPart;
  attachments: { filename?: string; contentType: string; bytes: Uint8Array }[];
  /** Highest Mailpact level the message claims (before any verification). */
  conformance: ConformanceLevel;
  problems: string[];
  mime: MimePart;
}

function isAttachment(p: MimePart): boolean {
  const disp = parseParamHeader(getHeader(p.headers, "Content-Disposition"));
  return disp.value === "attachment";
}

/** Parse a raw message. Pass bytes (Buffer/Uint8Array) when you have them. */
export function parseMessage(raw: string | Uint8Array): ParsedMessage {
  const mime = parseEntity(toBinaryString(raw));
  const headers = mime.headers;
  const problems: string[] = [];
  const disclosure = readDisclosure(headers);
  problems.push(...disclosure.problems);

  const fromList = parseAddressList(decodeHeader(getHeader(headers, "From")));
  if (fromList.length !== 1) problems.push("From must hold exactly one address");

  let text: string | undefined;
  let html: string | undefined;
  let intentPart: IntentPart | undefined;
  const attachments: ParsedMessage["attachments"] = [];
  let intentParts = 0;
  for (const { part, parent } of walkParts(mime)) {
    if (part.children.length) continue;
    const purpose = getHeader(part.headers, "Content-Purpose")?.trim().toLowerCase();
    if (part.contentType === "application/ld+json" && purpose === "machine-readable") {
      intentParts++;
      if (!intentPart) intentPart = { bytes: part.body, contentType: part.contentType, inAlternative: parent?.contentType === "multipart/alternative" };
      continue;
    }
    if (!isAttachment(part) && part.contentType === "text/plain" && text === undefined) {
      text = partText(part);
      continue;
    }
    if (!isAttachment(part) && part.contentType === "text/html" && html === undefined) {
      html = partText(part);
      continue;
    }
    const disp = parseParamHeader(getHeader(part.headers, "Content-Disposition"));
    const filename = paramFilename(disp.params, "filename") ?? paramFilename(part.params, "name");
    attachments.push({ ...(filename ? { filename: decodeEncodedWords(filename) } : {}), contentType: part.contentType, bytes: part.body });
  }
  // A calendar invite: the text/calendar part, or else an attached .ics file.
  let calendar: CalendarInfo | undefined;
  const calendarParts = [...walkParts(mime)]
    .map(({ part }) => part)
    .filter((p) => !p.children.length && (p.contentType === "text/calendar" || p.contentType === "application/ics"));
  calendarParts.sort((a, b) => Number(isAttachment(a)) - Number(isAttachment(b)) || Number(b.contentType === "text/calendar") - Number(a.contentType === "text/calendar"));
  for (const p of calendarParts) {
    const parsed = parseCalendar(partText(p));
    if (parsed?.events.length) {
      calendar = parsed;
      // A method on the Content-Type counts when the calendar itself names none.
      if (!calendar.method && p.params.method) calendar.method = p.params.method.toUpperCase();
      break;
    }
  }
  const messageId = getHeader(headers, "Message-ID")?.trim();
  const inReplyTo = getHeader(headers, "In-Reply-To")?.trim();
  const references = (getHeader(headers, "References") ?? "").match(/<[^>]+>/g) ?? [];
  const threadId = references[0] ?? inReplyTo?.match(/<[^>]+>/)?.[0] ?? messageId;

  if (intentParts > 1) problems.push("More than one machine-readable part; only the first is used");
  if (intentPart && !intentPart.inAlternative) problems.push("The intent part should sit in a multipart/alternative next to the human body");

  let conformance: ConformanceLevel = "none";
  if (disclosure.isAgent && disclosure.version !== undefined) conformance = "disclose";
  if (conformance === "disclose" && intentPart && disclosure.signature) conformance = "structured";

  return {
    headers,
    ...(fromList[0] ? { from: fromList[0] } : {}),
    to: parseAddressList(decodeHeader(getHeader(headers, "To"))),
    cc: parseAddressList(decodeHeader(getHeader(headers, "Cc"))),
    subject: getHeader(headers, "Subject") !== undefined ? decodeEncodedWords(getHeader(headers, "Subject")!) : undefined,
    date: getHeader(headers, "Date"),
    ...(messageId !== undefined ? { messageId } : {}),
    ...(inReplyTo !== undefined ? { inReplyTo } : {}),
    references,
    replyTo: parseAddressList(decodeHeader(getHeader(headers, "Reply-To"))),
    ...(threadId ? { threadId } : {}),
    ...(calendar ? { calendar } : {}),
    disclosure,
    ...(text !== undefined ? { text } : {}),
    ...(html !== undefined ? { html } : {}),
    ...(intentPart ? { intentPart } : {}),
    attachments,
    conformance,
    problems,
    mime,
  };
}

function decodeHeader(v: string | undefined): string | undefined {
  return v === undefined ? undefined : decodeEncodedWords(v);
}

// ---------------------------------------------------------------------------
// Reading the intent safely

export type IntentStatus =
  /** Signature valid, JSON valid, from/to match: safe to consider acting on. */
  | "verified"
  /** No intent part in the message. */
  | "none"
  /** Intent part present but no Mailpact-Signature. */
  | "unsigned"
  /** Signature present but bad, malformed, or from an unknown key. */
  | "bad-signature"
  /** Signature fine but the JSON is not a valid Intent. */
  | "malformed"
  /** Signed and valid, but from/to do not match this message and receiver (possible replay). */
  | "mismatch";

export interface IntentReading {
  status: IntentStatus;
  /** Only set when status is "verified". */
  intent?: Intent;
  /** Other JSON-LD nodes beside the intent (e.g. a schema.org Event). Only when verified. */
  others?: unknown[];
  /** What to treat the message as: the intent type when verified, otherwise info.share. */
  effectiveType: string;
  signature?: SignatureResult;
  reasons: string[];
}

export interface ReadIntentOptions {
  /** Public keys of the sender's domain (mailpact-keys.json), or a jose key resolver. */
  keys: MailpactKeysFile | KeyResolver;
  /** The address this receiver read the message at; must be in intent.to. */
  receivingAddress: string;
  /** Intent types this receiver recognizes (default: the core catalog). */
  recognizedTypes?: readonly string[];
}

/**
 * Verify, then parse, the intent part (spec Layer 4: verify exact bytes before parsing).
 * Anything that is not fully verified comes back as info.share with no intent object.
 */
export async function readIntent(msg: ParsedMessage, opts: ReadIntentOptions): Promise<IntentReading> {
  const downgrade = (status: IntentStatus, reasons: string[], signature?: SignatureResult): IntentReading => ({
    status,
    effectiveType: "info.share",
    reasons,
    ...(signature ? { signature } : {}),
  });
  if (!msg.intentPart) return downgrade("none", ["no machine-readable part"]);
  if (!msg.disclosure.signature) return downgrade("unsigned", ["no Mailpact-Signature header"]);
  const signature = await verifyIntentSignature(msg.disclosure.signature, msg.intentPart.bytes, opts.keys);
  if (signature.status !== "valid") return downgrade("bad-signature", [`signature ${signature.status}${signature.error ? `: ${signature.error}` : ""}`], signature);

  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(msg.intentPart.bytes));
  } catch {
    return downgrade("malformed", ["intent part is not UTF-8 JSON"], signature);
  }
  const extracted = extractIntent(json);
  if (extracted.error) return downgrade("malformed", [extracted.error], signature);
  const v = validateIntent(extracted.intent);
  if (!v.ok) return downgrade("malformed", v.errors, signature);
  const intent = extracted.intent as Intent;

  const reasons: string[] = [];
  if (!msg.from || !sameAddress(intent.from, msg.from.address)) reasons.push("intent.from does not match the From address");
  if (!intent.to.some((t) => sameAddress(t, opts.receivingAddress))) reasons.push("intent.to does not include the receiving address");
  if (reasons.length) return downgrade("mismatch", reasons, signature);

  return { status: "verified", intent, others: extracted.others, effectiveType: effectiveType(intent.type, opts.recognizedTypes), signature, reasons: [] };
}

/** For debugging and display only: parse the intent JSON WITHOUT verifying it. Never act on this. */
export function inspectUnverifiedIntent(msg: ParsedMessage): unknown {
  if (!msg.intentPart) return undefined;
  try {
    return JSON.parse(new TextDecoder().decode(msg.intentPart.bytes));
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Replies

export interface ReplyOptions extends Omit<ComposeOptions, "to" | "subject" | "hops" | "inReplyTo" | "references" | "autoSubmitted"> {
  /** Defaults to "Re: " + the incoming subject. */
  subject?: string;
  /** Defaults to the incoming From. */
  to?: AddressInput[];
}

/**
 * Compose an automated reply: sets Mailpact-Hops to the incoming value plus one,
 * Auto-Submitted: auto-replied, In-Reply-To and References.
 * Throws if the incoming hop count has reached the limit.
 */
export async function composeReply(incoming: ParsedMessage, opts: ReplyOptions): Promise<ComposedMessage> {
  const hops = incoming.disclosure.hops + 1;
  if (incoming.disclosure.hops >= MAX_HOPS) throw new Error(`Mailpact-Hops reached ${MAX_HOPS}; automated replies are not allowed`);
  const to = opts.to ?? (incoming.from ? [incoming.from] : []);
  if (to.length === 0) throw new Error("The incoming message has no From address to reply to");
  const subj = incoming.subject ?? "";
  const subject = opts.subject ?? (/^re:/i.test(subj) ? subj : `Re: ${subj}`);
  const references = [...incoming.references];
  if (incoming.messageId) references.push(incoming.messageId);
  return composeMessage({
    ...opts,
    to,
    subject,
    hops,
    autoSubmitted: "auto-replied",
    ...(incoming.messageId ? { inReplyTo: incoming.messageId } : {}),
    references,
  });
}
