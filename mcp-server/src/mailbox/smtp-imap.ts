/**
 * Any ordinary email account: send with SMTP (nodemailer), read with IMAP
 * (imapflow). Works with your own domain, Fastmail, Gmail app passwords,
 * Microsoft 365, a self-hosted server, or a hosted Mailpact service.
 */
import { ImapFlow } from "imapflow";
import nodemailer from "nodemailer";
import type { Envelope, ListOptions, SendHints, Mailbox, MailboxSummary, SendResult } from "./types.js";

export interface SmtpOptions {
  host: string;
  /** Default 465 when secure, otherwise 587. */
  port?: number;
  /** true = TLS from the start (port 465). false = STARTTLS (port 587). Default true. */
  secure?: boolean;
  user: string;
  password: string;
}

export interface ImapOptions {
  host: string;
  /** Default 993. */
  port?: number;
  /** Default true. */
  secure?: boolean;
  user: string;
  password: string;
  /** Default "INBOX". */
  mailbox?: string;
}

export interface DkimOptions {
  /** Your domain, e.g. the part after @ in the agent's address. */
  domainName: string;
  /** DNS selector: the key is published at <selector>._domainkey.<domain>. */
  keySelector: string;
  /** PEM private key. */
  privateKey: string;
}

export interface SmtpImapMailboxOptions {
  smtp: SmtpOptions;
  imap: ImapOptions;
  /**
   * Sign DKIM here instead of relying on the mail provider. Only needed when
   * your provider does not DKIM-sign, or does not sign the Mailpact headers.
   */
  dkim?: DkimOptions;
}

export class SmtpImapMailbox implements Mailbox {
  readonly kind = "smtp-imap";
  private readonly transport: ReturnType<typeof nodemailer.createTransport>;
  constructor(private readonly opts: SmtpImapMailboxOptions) {
    const secure = opts.smtp.secure ?? true;
    this.transport = nodemailer.createTransport({
      host: opts.smtp.host,
      port: opts.smtp.port ?? (secure ? 465 : 587),
      secure,
      requireTLS: true,
      auth: { user: opts.smtp.user, pass: opts.smtp.password },
    });
  }

  async send(raw: string, envelope: Envelope, hints: SendHints = {}): Promise<SendResult> {
    const dkimHeaders = hints.dkimHeaders;
    const info: { accepted?: unknown; rejected?: unknown; messageId?: unknown } = await this.transport.sendMail({
      envelope: { from: envelope.from, to: [...envelope.to] },
      raw,
      ...(this.opts.dkim
        ? { dkim: { ...this.opts.dkim, ...(dkimHeaders?.length ? { headerFieldNames: dkimHeaders.join(":") } : {}) } }
        : {}),
    });
    const list = (v: unknown): string[] => (Array.isArray(v) ? v.map((x) => (typeof x === "string" ? x : String((x as { address?: string }).address ?? x))) : []);
    return { accepted: list(info.accepted), rejected: list(info.rejected), ...(info.messageId ? { providerId: String(info.messageId) } : {}) };
  }

  private async withImap<T>(fn: (client: ImapFlow) => Promise<T>): Promise<T> {
    const i = this.opts.imap;
    const client = new ImapFlow({
      host: i.host,
      port: i.port ?? 993,
      secure: i.secure ?? true,
      auth: { user: i.user, pass: i.password },
      logger: false,
    });
    await client.connect();
    try {
      const lock = await client.getMailboxLock(i.mailbox ?? "INBOX");
      try {
        return await fn(client);
      } finally {
        lock.release();
      }
    } finally {
      await client.logout().catch(() => undefined);
    }
  }

  async list(opts: ListOptions): Promise<MailboxSummary[]> {
    return this.withImap(async (client) => {
      const criteria: Record<string, unknown> = opts.unseenOnly ? { seen: false } : { all: true };
      // IMAP TEXT searches the headers and body for the words as written.
      const query = (opts.query ?? "").replace(/\s+/g, " ").trim();
      if (query) criteria.text = query;
      if (opts.before !== undefined) {
        if (!/^\d+$/.test(opts.before)) throw new Error(`Unknown message id ${opts.before}`);
        const top = Number(opts.before) - 1;
        if (top < 1) return [];
        criteria.uid = `1:${top}`;
      }
      const found = await client.search(criteria, { uid: true });
      const uids = (found || []).sort((a, b) => b - a).slice(0, opts.limit);
      if (uids.length === 0) return [];
      const out: MailboxSummary[] = [];
      for await (const m of client.fetch(uids, { uid: true, envelope: true, flags: true, size: true }, { uid: true })) {
        const from = m.envelope?.from?.[0]?.address;
        const date = m.envelope?.date ? new Date(m.envelope.date) : undefined;
        out.push({
          id: String(m.uid),
          ...(from ? { from } : {}),
          ...(m.envelope?.subject !== undefined ? { subject: m.envelope.subject } : {}),
          ...(date && !isNaN(date.getTime()) ? { date: date.toISOString() } : {}),
          seen: m.flags?.has("\\Seen") ?? false,
          ...(m.size !== undefined ? { size: m.size } : {}),
        });
      }
      return out.sort((a, b) => Number(b.id) - Number(a.id));
    });
  }

  async fetchRaw(id: string): Promise<Uint8Array> {
    if (!/^\d+$/.test(id)) throw new Error(`Unknown message id ${id}`);
    return this.withImap(async (client) => {
      const m = await client.fetchOne(id, { source: true }, { uid: true });
      if (!m || !m.source) throw new Error(`Message ${id} not found`);
      return new Uint8Array(m.source);
    });
  }

  async markSeen(id: string): Promise<void> {
    if (!/^\d+$/.test(id)) throw new Error(`Unknown message id ${id}`);
    await this.withImap(async (client) => {
      await client.messageFlagsAdd(id, ["\\Seen"], { uid: true });
    });
  }

  async close(): Promise<void> {
    this.transport.close();
  }
}
