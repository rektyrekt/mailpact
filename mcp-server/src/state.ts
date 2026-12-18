/**
 * Everything the server must remember between runs, kept as small JSON files
 * in one folder: the stop list, seen intent ids (replay protection), what was
 * decided about each message read, approvals, and the send log.
 *
 * The send log is also the rate limiter: counting sends in the last 24 hours
 * needs no other storage.
 */
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import type { ResolvedAttachment } from "./attachments.js";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { type ApprovalCategory, type RateLimiter, type ReplayStore, type SendLogEntry, type StopList, domainOf } from "mailpact";

const DAY = 24 * 60 * 60 * 1000;

export interface StoredDecision {
  mailboxId: string;
  messageId?: string;
  from?: string;
  action: string;
  effectiveType: string;
  intentId?: string;
  intentType?: string;
  replyTypes: string[];
  mayAutoReply: boolean;
  approvalId?: string;
  at: string;
}

export interface PendingSend {
  to: string[];
  cc?: string[];
  subject: string;
  text: string;
  intent?: {
    type: string;
    summary: string;
    data?: Record<string, unknown>;
    reply_types?: string[];
    requires?: "none" | "human-approval";
    expires?: string;
  };
  reason: string;
  replyTo?: string;
  /** "markdown": also send a formatted (HTML) version made from text. */
  format?: "plain" | "markdown";
  /** Files, already read and checked, so an approved email goes out exactly as approved. */
  attachments?: ResolvedAttachment[];
  /** A calendar invite or answer (iCalendar text), built when the tool was called. */
  calendar?: { method: string; ics: string; uid: string; summary: string; sequence?: number; start?: string; end?: string };
}

/** An invite this agent sent, so a later change or cancellation reuses its id and raises its sequence. */
export interface SentInvite {
  uid: string;
  sequence: number;
  summary: string;
  to: string[];
  start?: string;
  end?: string;
  cancelled?: boolean;
  at: string;
}

export interface Approval {
  id: string;
  /**
   * "send": the agent wants to send something. "incoming": the agent wants to act on a verified intent.
   * "stop": a reply asked the agent to stop, but its sender could not be proven; approving adds them to the stop list.
   */
  kind: "send" | "incoming" | "stop";
  status: "pending" | "approved" | "denied" | "used";
  createdAt: string;
  decidedAt?: string;
  decidedBy?: "elicitation" | "cli";
  /** What a person is asked to approve, in plain words. */
  summary: string;
  categories: ApprovalCategory[];
  reasons: string[];
  send?: PendingSend;
  incoming?: { mailboxId: string; from?: string; intentId?: string; intentType?: string; data?: unknown };
}

function readJson<T>(path: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return fallback;
  }
}

function writeJson(path: string, value: unknown): void {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, path);
}

export class StateStore implements StopList, ReplayStore, RateLimiter {
  private readonly paths;
  constructor(
    readonly dir: string,
    private readonly now: () => number = Date.now,
  ) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.paths = {
      stop: join(dir, "stop-list.json"),
      replay: join(dir, "seen-intents.json"),
      decisions: join(dir, "decisions.json"),
      approvals: join(dir, "approvals.json"),
      log: join(dir, "send-log.jsonl"),
      known: join(dir, "known-recipients.json"),
      invites: join(dir, "invites.json"),
    };
  }

  // ---- stop list -----------------------------------------------------------
  stopped(): string[] {
    return readJson<string[]>(this.paths.stop, []);
  }
  /** On the stop list, or a person approved an unproven stop request from this address. */
  has(address: string): boolean {
    const a = address.toLowerCase();
    return this.stopped().includes(a) || this.stopApprovals(a).some((x) => x.status === "approved" || x.status === "used");
  }
  /** Unproven stop requests from this address that nobody has decided on yet. */
  pendingStop(address: string): Approval[] {
    return this.stopApprovals(address.toLowerCase()).filter((x) => x.status === "pending");
  }
  private stopApprovals(a: string): Approval[] {
    return this.approvals().filter((x) => x.kind === "stop" && x.incoming?.from?.toLowerCase() === a);
  }

  // ---- known recipients (for the new-recipient hold) ------------------------
  /** Addresses this agent has sent to successfully. People who only wrote in first don't count. */
  isKnown(address: string): boolean {
    return readJson<string[]>(this.paths.known, []).includes(address.toLowerCase());
  }
  addKnown(addresses: string[]): void {
    const all = new Set(readJson<string[]>(this.paths.known, []));
    for (const a of addresses) all.add(a.toLowerCase());
    writeJson(this.paths.known, [...all].sort());
  }
  add(address: string): void {
    const list = new Set(this.stopped());
    list.add(address.toLowerCase());
    writeJson(this.paths.stop, [...list].sort());
  }
  /** Only a person (CLI) removes addresses; there is no tool for it. */
  remove(address: string): boolean {
    const list = this.stopped();
    const next = list.filter((a) => a !== address.toLowerCase());
    writeJson(this.paths.stop, next);
    return next.length !== list.length;
  }

  // ---- replay protection --------------------------------------------------
  checkAndRecord(id: string, expiresAt: number): boolean {
    const t = this.now();
    const seen = Object.fromEntries(Object.entries(readJson<Record<string, number>>(this.paths.replay, {})).filter(([, exp]) => exp >= t));
    if (id in seen) return false;
    seen[id] = expiresAt;
    writeJson(this.paths.replay, seen);
    return true;
  }

  // ---- decisions about messages read --------------------------------------
  decision(mailboxId: string): StoredDecision | undefined {
    return readJson<Record<string, StoredDecision>>(this.paths.decisions, {})[mailboxId];
  }
  saveDecision(d: StoredDecision): void {
    const all = readJson<Record<string, StoredDecision>>(this.paths.decisions, {});
    all[d.mailboxId] = d;
    writeJson(this.paths.decisions, all);
  }

  // ---- approvals ----------------------------------------------------------
  approvals(): Approval[] {
    return readJson<Approval[]>(this.paths.approvals, []);
  }
  approval(id: string): Approval | undefined {
    return this.approvals().find((a) => a.id === id);
  }
  createApproval(a: Omit<Approval, "id" | "status" | "createdAt">): Approval {
    const full: Approval = { ...a, id: `ap-${randomUUID().slice(0, 8)}`, status: "pending", createdAt: new Date(this.now()).toISOString() };
    writeJson(this.paths.approvals, [...this.approvals(), full]);
    return full;
  }
  updateApproval(id: string, patch: Partial<Approval>): Approval {
    const all = this.approvals();
    const i = all.findIndex((a) => a.id === id);
    if (i === -1) throw new Error(`No approval ${id}`);
    all[i] = { ...all[i]!, ...patch };
    writeJson(this.paths.approvals, all);
    return all[i]!;
  }

  // ---- invites this agent sent ---------------------------------------------
  invite(uid: string): SentInvite | undefined {
    return readJson<Record<string, SentInvite>>(this.paths.invites, {})[uid];
  }
  saveInvite(i: SentInvite): void {
    const all = readJson<Record<string, SentInvite>>(this.paths.invites, {});
    all[i.uid] = i;
    writeJson(this.paths.invites, all);
  }

  // ---- send log and rate limits --------------------------------------------
  log(): SendLogEntry[] {
    let text = "";
    try {
      text = readFileSync(this.paths.log, "utf8");
    } catch {
      return [];
    }
    return text
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as SendLogEntry);
  }
  append(entry: SendLogEntry): void {
    appendFileSync(this.paths.log, JSON.stringify(entry) + "\n", { mode: 0o600 });
  }
  private recent(): SendLogEntry[] {
    const cutoff = this.now() - DAY;
    return this.log().filter((e) => Date.parse(e.at) > cutoff);
  }
  /** Messages sent in the last 24 hours, to anyone. */
  sentToday(): number {
    return this.recent().length;
  }
  /** RateLimiter: messages to a domain in the last 24 hours. The sender is always this agent. */
  count(_sender: string, recipientDomain: string): number {
    const d = recipientDomain.toLowerCase();
    return this.recent().filter((e) => e.to.some((t) => domainOf(t).toLowerCase() === d)).length;
  }
  /** Counting comes from the send log, so recording is a no-op. */
  record(): void {}
}
