/**
 * A Mailbox is whatever actually moves mail: an SMTP + IMAP account, a
 * provider's HTTP API, or a folder of .eml files. The Mailpact tools never
 * care which; they only build, sign, parse and verify messages.
 */
export interface MailboxSummary {
  /** Stable id for fetchRaw / markSeen (an IMAP UID, a file name, a provider id). */
  id: string;
  from?: string;
  subject?: string;
  /** ISO 8601 when known. */
  date?: string;
  seen: boolean;
  size?: number;
  /**
   * The provider says this came from the mailbox owner's own address and passed DMARC
   * (for example a forward from them). mailpact_read checks this again itself.
   */
  from_owner?: boolean;
}

export interface Envelope {
  /** SMTP MAIL FROM: normally the agent's own address. */
  from: string;
  /** SMTP RCPT TO: every To and Cc address. */
  to: string[];
}

export interface SendResult {
  accepted: string[];
  rejected: string[];
  /** Provider's own id, if it gives one. */
  providerId?: string;
  /** Recipients of a message the mailbox's owner must approve before it goes out (nothing sent yet). */
  held?: string[];
  /** The Message-ID each recipient actually got, when the provider replaced ours. */
  messageIds?: Record<string, string>;
}

/** Settings the mailbox's human owner chose at their provider (for example in a web inbox). */
export interface OwnerSettings {
  /** false: leave out the visible "Sent by an AI agent" line. The disclosure headers are always sent. */
  disclosureLine?: boolean;
}

/** The provider's own view of this mailbox. Its limits apply on top of the agent's own. */
export interface ProviderStatus {
  /** false while the owner hasn't confirmed the agent yet. */
  ownerConfirmed?: boolean;
  /** While unconfirmed, the only addresses the agent may email. */
  sendOnlyTo?: string[];
  sentToday?: number;
  dailyLimit?: number;
  /** ISO 8601. */
  resetsAt?: string;
}

export interface SendHints {
  /** Header names a DKIM signer must cover (Agent-of, Mailpact-*, ...). */
  dkimHeaders?: string[];
}

export interface ListOptions {
  limit: number;
  unseenOnly: boolean;
  /** Words to find in the sender, subject or message text (case-insensitive). */
  query?: string;
  /** Only messages older than the message with this id (paging back). */
  before?: string;
}

export interface Mailbox {
  /** Short label shown to the agent, e.g. "smtp-imap". */
  readonly kind: string;
  /** Send a complete RFC 5322 message exactly as given (CRLF line endings). */
  send(raw: string, envelope: Envelope, hints?: SendHints): Promise<SendResult>;
  /** Newest first. */
  list(opts: ListOptions): Promise<MailboxSummary[]>;
  /** The exact message bytes, as received (signatures cover exact bytes). */
  fetchRaw(id: string): Promise<Uint8Array>;
  markSeen(id: string): Promise<void>;
  /** The owner's settings, if the provider has any. */
  ownerSettings?(): Promise<OwnerSettings>;
  /** What the provider itself allows right now (its own daily limit, owner confirmation), if it says. */
  providerStatus?(): Promise<ProviderStatus | undefined>;
  close?(): Promise<void>;
}
