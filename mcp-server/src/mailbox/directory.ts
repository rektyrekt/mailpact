/**
 * A mailbox made of two folders: incoming .eml files are read from `inbox`,
 * sent messages are written to `outbox`. Useful for demos, tests and for
 * plugging in any mail system that can drop files in a folder.
 * It does no DKIM and no delivery; that is the mail system's job.
 */
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { parseMessage } from "mailpact";
import type { Envelope, ListOptions, Mailbox, MailboxSummary, SendResult } from "./types.js";

export interface DirectoryMailboxOptions {
  inbox: string;
  outbox: string;
}

const SEEN_FILE = ".mailpact-seen.json";

/** Every word of the query appears somewhere in the fields (case-insensitive). */
export function matchesQuery(query: string, fields: (string | undefined)[]): boolean {
  const hay = fields.filter(Boolean).join("\n").toLowerCase();
  return query
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((w) => hay.includes(w));
}

export class DirectoryMailbox implements Mailbox {
  readonly kind = "directory";
  constructor(private readonly opts: DirectoryMailboxOptions) {}

  private async seen(): Promise<Set<string>> {
    try {
      return new Set(JSON.parse(await readFile(join(this.opts.inbox, SEEN_FILE), "utf8")) as string[]);
    } catch {
      return new Set();
    }
  }

  private safeId(id: string): string {
    const name = basename(id);
    if (name !== id || !name.endsWith(".eml")) throw new Error(`Unknown message id ${id}`);
    return name;
  }

  async send(raw: string, envelope: Envelope): Promise<SendResult> {
    await mkdir(this.opts.outbox, { recursive: true });
    const msg = parseMessage(raw);
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const idPart = (msg.messageId ?? "").replace(/[^A-Za-z0-9._-]/g, "").slice(0, 60) || "message";
    await writeFile(join(this.opts.outbox, `${stamp}-${idPart}.eml`), raw);
    return { accepted: [...envelope.to], rejected: [] };
  }

  async list(opts: ListOptions): Promise<MailboxSummary[]> {
    await mkdir(this.opts.inbox, { recursive: true });
    const seen = await this.seen();
    const names = (await readdir(this.opts.inbox)).filter((n) => n.endsWith(".eml"));
    const items: (MailboxSummary & { mtime: number })[] = [];
    for (const name of names) {
      if (opts.unseenOnly && seen.has(name)) continue;
      const path = join(this.opts.inbox, name);
      const [st, bytes] = await Promise.all([stat(path), readFile(path)]);
      const msg = parseMessage(bytes);
      if (opts.query && !matchesQuery(opts.query, [msg.from?.address, msg.from?.name, msg.subject, msg.text, msg.html])) continue;
      const d = msg.date ? new Date(msg.date) : undefined;
      items.push({
        id: name,
        ...(msg.from ? { from: msg.from.address } : {}),
        ...(msg.subject !== undefined ? { subject: msg.subject } : {}),
        ...(d && !isNaN(d.getTime()) ? { date: d.toISOString() } : {}),
        seen: seen.has(name),
        size: st.size,
        mtime: d && !isNaN(d.getTime()) ? d.getTime() : st.mtimeMs,
      });
    }
    items.sort((a, b) => b.mtime - a.mtime || (a.id < b.id ? 1 : -1));
    let start = 0;
    if (opts.before) {
      const i = items.findIndex((m) => m.id === opts.before);
      start = i === -1 ? items.length : i + 1;
    }
    return items.slice(start, start + opts.limit).map(({ mtime: _m, ...s }) => s);
  }

  async fetchRaw(id: string): Promise<Uint8Array> {
    return readFile(join(this.opts.inbox, this.safeId(id)));
  }

  async markSeen(id: string): Promise<void> {
    const seen = await this.seen();
    seen.add(this.safeId(id));
    await writeFile(join(this.opts.inbox, SEEN_FILE), JSON.stringify([...seen]));
  }
}
