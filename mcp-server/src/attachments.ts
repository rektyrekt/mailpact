/**
 * Files on email: what an agent may attach, how incoming attachments are
 * shown to it, and the small text conversions (Markdown to HTML for
 * formatted mail, HTML to text for mail that only has an HTML body).
 */
import { readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, relative, resolve } from "node:path";

/** An attachment as the agent gives it to mailpact_send / mailpact_reply. */
export interface AttachmentInput {
  path?: string;
  text?: string;
  base64?: string;
  filename?: string;
  content_type?: string;
}

/** An attachment ready to send: kept as base64 so an approved email goes out exactly as approved. */
export interface ResolvedAttachment {
  filename: string;
  contentType: string;
  base64: string;
  bytes: number;
  /** Where it came from, for the person who approves or reads the send log. */
  source: "file" | "text" | "base64";
}

export const MAX_ATTACHMENTS = 10;
/** Default total size of all attachments on one email (before base64). */
export const DEFAULT_MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;

const TYPES: Record<string, string> = {
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".csv": "text/csv",
  ".tsv": "text/tab-separated-values",
  ".html": "text/html",
  ".htm": "text/html",
  ".json": "application/json",
  ".xml": "application/xml",
  ".ics": "text/calendar",
  ".vcf": "text/vcard",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".zip": "application/zip",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".doc": "application/msword",
  ".xls": "application/vnd.ms-excel",
  ".odt": "application/vnd.oasis.opendocument.text",
  ".ods": "application/vnd.oasis.opendocument.spreadsheet",
  ".mp3": "audio/mpeg",
  ".mp4": "video/mp4",
};

export function contentTypeFor(filename: string): string {
  return TYPES[extname(filename).toLowerCase()] ?? "application/octet-stream";
}

/** Folders and files that hold passwords, keys and tokens. Never attached, whatever the agent asks. */
const SECRET_DIRS = new Set([".ssh", ".gnupg", ".aws", ".azure", ".kube", ".docker", ".gcloud", ".password-store", ".1password", "keychains"]);
const SECRET_FILES =
  /^(\.env(\..*)?|\.npmrc|\.pypirc|\.netrc|_netrc|\.pgpass|\.git-credentials|\.htpasswd|id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|known_hosts|authorized_keys|credentials(\.json)?|.*\.(pem|key|p12|pfx|jks|keystore|kdbx|ppk|asc|gpg)|login\.keychain(-db)?|cookies(\.sqlite)?|login data|web data)$/i;

/**
 * Why a file must not be attached, or undefined when it may be.
 * `privateDirs` are this server's own folders (its state and settings).
 */
/** Is `path` inside `dir` (or `dir` itself)? Both already resolved. */
function inside(dir: string, path: string): boolean {
  const rel = relative(dir, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export function secretFileReason(path: string, privateDirs: string[], allowedDirs: string[] = []): string | undefined {
  const parts = path.split(/[\\/]+/).map((p) => p.toLowerCase());
  if (parts.some((p) => SECRET_DIRS.has(p))) return "it is in a folder that holds keys or passwords";
  if (parts.some((p, i) => p === ".config" && ["gcloud", "gh", "op"].includes(parts[i + 1] ?? ""))) return "it is in a folder that holds keys or passwords";
  if (SECRET_FILES.test(basename(path))) return "it looks like a key, password or token file";
  // Files saved from received mail (mailpact_save_attachment) may be sent on, though they sit in our own folder.
  if (allowedDirs.some((d) => inside(d, path) && path !== d)) return undefined;
  for (const d of privateDirs) if (inside(d, path)) return "it belongs to this email tool's own settings";
  return undefined;
}

function cleanFilename(name: string): string {
  // eslint-disable-next-line no-control-regex
  const n = name.replace(/[\u0000-\u001f\u007f"\\/]/g, "_").trim().slice(0, 150);
  return n || "attachment";
}

function cleanContentType(t: string | undefined, filename: string): string {
  const v = (t ?? "").trim().toLowerCase();
  // type/subtype only: no parameters, nothing that could break the header.
  return /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(v) ? v : contentTypeFor(filename);
}

/** Read and check the agent's attachments. Throws an Error whose message the agent can read. */
export function resolveAttachments(
  inputs: AttachmentInput[],
  opts: { baseDir: string; privateDirs: string[]; maxBytes: number; /** Folders inside privateDirs whose files may be attached. */ allowedDirs?: string[] },
): ResolvedAttachment[] {
  if (inputs.length > MAX_ATTACHMENTS) throw new Error(`at most ${MAX_ATTACHMENTS} attachments on one email`);
  const out: ResolvedAttachment[] = [];
  let total = 0;
  const privateDirs = opts.privateDirs.map((d) => realOrSame(resolve(d)));
  const allowedDirs = (opts.allowedDirs ?? []).map((d) => realOrSame(resolve(d)));
  for (const [i, a] of inputs.entries()) {
    const given = [a.path, a.text, a.base64].filter((v) => v !== undefined).length;
    if (given !== 1) throw new Error(`attachment ${i + 1}: give exactly one of path, text or base64`);
    let bytes: Buffer;
    let filename: string;
    let source: ResolvedAttachment["source"];
    if (a.path !== undefined) {
      const full = realOrSame(resolve(opts.baseDir, a.path));
      const why = secretFileReason(full, privateDirs, allowedDirs);
      if (why) throw new Error(`attachment ${i + 1}: ${a.path} can't be attached because ${why}`);
      let st;
      try {
        st = statSync(full);
      } catch {
        throw new Error(`attachment ${i + 1}: no file at ${full}`);
      }
      if (!st.isFile()) throw new Error(`attachment ${i + 1}: ${full} is not a file`);
      if (st.size > opts.maxBytes) throw new Error(`attachment ${i + 1}: ${basename(full)} is ${st.size} bytes; the limit is ${opts.maxBytes} bytes for all attachments together`);
      bytes = readFileSync(full);
      filename = a.filename ?? basename(full);
      source = "file";
    } else if (a.text !== undefined) {
      bytes = Buffer.from(a.text, "utf8");
      filename = a.filename ?? "attachment.txt";
      source = "text";
    } else {
      const b64 = a.base64!.replace(/\s+/g, "");
      if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) throw new Error(`attachment ${i + 1}: base64 is not valid`);
      bytes = Buffer.from(b64, "base64");
      if (!a.filename) throw new Error(`attachment ${i + 1}: give a filename with base64 content`);
      filename = a.filename;
      source = "base64";
    }
    total += bytes.length;
    if (total > opts.maxBytes) throw new Error(`attachments add up to more than ${opts.maxBytes} bytes, the limit for one email`);
    filename = cleanFilename(filename);
    let contentType = cleanContentType(a.content_type, filename);
    if (source === "text" && !a.content_type && contentType === "application/octet-stream") contentType = "text/plain";
    out.push({ filename, contentType, base64: bytes.toString("base64"), bytes: bytes.length, source });
  }
  return out;
}

function realOrSame(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    // A file that doesn't exist yet: resolve its folder, so ../ tricks through links are still caught.
    try {
      return resolve(realpathSync(dirname(p)), basename(p));
    } catch {
      return p;
    }
  }
}

/** Attachment types whose text an agent can read directly. */
export function isReadableText(contentType: string): boolean {
  const t = contentType.toLowerCase();
  return (
    t.startsWith("text/") ||
    ["application/json", "application/ld+json", "application/xml", "application/csv", "application/x-yaml", "application/yaml", "application/ics", "message/delivery-status"].includes(t) ||
    t.endsWith("+json") ||
    t.endsWith("+xml")
  );
}

/** A safe file name to save an attachment under on this computer. */
export function safeSaveName(filename: string | undefined, index: number): string {
  let n = (filename ?? "").normalize("NFC");
  n = n.split(/[\\/]/).pop() ?? "";
  // eslint-disable-next-line no-control-regex
  n = n.replace(/[\u0000-\u001f\u007f<>:"|?*]/g, "_").replace(/^[.\s]+/, "").replace(/[.\s]+$/, "").slice(0, 120);
  if (!n || /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(n)) n = `attachment-${index + 1}`;
  return n;
}

export function safeFolderName(id: string): string {
  return id.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "_").slice(0, 80) || "message";
}

// ---------------------------------------------------------------------------
// Text conversions

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function inline(s: string): string {
  // Escape first, so nothing the agent writes can become markup of its own.
  let t = escapeHtml(s);
  const codes: string[] = [];
  t = t.replace(/`([^`]+)`/g, (_m, c: string) => {
    codes.push(c);
    return `\u0000${codes.length - 1}\u0000`;
  });
  t = t.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+|mailto:[^\s)]+)\)/g, (_m, label: string, url: string) => `<a href="${url}">${label}</a>`);
  t = t.replace(/(^|[\s(])(https?:\/\/[^\s<]+[^\s<.,;:!?)])/g, (_m, pre: string, url: string) => `${pre}<a href="${url}">${url}</a>`);
  t = t.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>").replace(/__([^_]+)__/g, "<strong>$1</strong>");
  t = t.replace(/(^|[^*\w])\*([^*\s][^*]*)\*(?!\w)/g, "$1<em>$2</em>").replace(/(^|[^_\w])_([^_\s][^_]*)_(?!\w)/g, "$1<em>$2</em>");
  // eslint-disable-next-line no-control-regex
  return t.replace(/\u0000(\d+)\u0000/g, (_m, i: string) => `<code>${codes[Number(i)]}</code>`);
}

/**
 * A small, safe Markdown subset to HTML: headings, paragraphs, bold, italic,
 * inline code, links, bullet and numbered lists, quotes and code blocks.
 * Raw HTML in the input is shown as text, never as markup.
 */
export function markdownToHtml(md: string): string {
  const lines = md.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  let para: string[] = [];
  let list: { tag: "ul" | "ol"; items: string[] } | undefined;
  let quote: string[] = [];
  const flushPara = () => {
    if (para.length) out.push(`<p>${para.map(inline).join("<br>")}</p>`);
    para = [];
  };
  const flushList = () => {
    if (list) out.push(`<${list.tag}>${list.items.map((i) => `<li>${inline(i)}</li>`).join("")}</${list.tag}>`);
    list = undefined;
  };
  const flushQuote = () => {
    if (quote.length) out.push(`<blockquote style="margin:0 0 0 .8em;padding-left:.8em;border-left:3px solid #ccc;color:#555">${quote.map(inline).join("<br>")}</blockquote>`);
    quote = [];
  };
  const flushAll = () => {
    flushPara();
    flushList();
    flushQuote();
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^```/.test(line)) {
      flushAll();
      const code: string[] = [];
      for (i++; i < lines.length && !/^```/.test(lines[i]!); i++) code.push(lines[i]!);
      out.push(`<pre style="background:#f4f4f4;padding:.6em;overflow:auto"><code>${escapeHtml(code.join("\n"))}</code></pre>`);
      continue;
    }
    if (/^\s*$/.test(line)) {
      flushAll();
      continue;
    }
    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) {
      flushAll();
      const level = Math.min(h[1]!.length + 1, 6); // # becomes h2: an email has no page title
      out.push(`<h${level}>${inline(h[2]!.replace(/\s+#+\s*$/, ""))}</h${level}>`);
      continue;
    }
    if (/^\s*(---+|\*\*\*+)\s*$/.test(line)) {
      flushAll();
      out.push("<hr>");
      continue;
    }
    const q = /^>\s?(.*)$/.exec(line);
    if (q) {
      flushPara();
      flushList();
      quote.push(q[1]!);
      continue;
    }
    const ul = /^\s*[-*+]\s+(.*)$/.exec(line);
    const ol = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    if (ul || ol) {
      flushPara();
      flushQuote();
      const tag = ul ? "ul" : "ol";
      if (list && list.tag !== tag) flushList();
      list ??= { tag, items: [] };
      list.items.push((ul ?? ol)![1]!);
      continue;
    }
    if (list && /^\s{2,}\S/.test(line)) {
      list.items[list.items.length - 1] += ` ${line.trim()}`;
      continue;
    }
    flushList();
    flushQuote();
    para.push(line);
  }
  flushAll();
  return `<div style="font-family:sans-serif;font-size:15px;line-height:1.5">${out.join("\n")}</div>`;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

/** Readable text from an HTML body, for mail that has no plain-text part. */
export function htmlToText(html: string): string {
  let t = html
    .replace(/<(script|style|head|title)\b[\s\S]*?<\/\1\s*>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a\s*>/gi, (_m, href: string, label: string) => {
      const l = label.replace(/<[^>]+>/g, "").trim();
      return l && l !== href ? `${l} (${href})` : href;
    })
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<li\b[^>]*>/gi, "\n- ")
    .replace(/<\/(p|div|h[1-6]|tr|table|ul|ol|blockquote|pre|section|article|header|footer)\s*>/gi, "\n\n")
    .replace(/<[^>]+>/g, "");
  t = t.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
  return t
    .split("\n")
    .map((l) => l.replace(/[ \t\u00a0]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
