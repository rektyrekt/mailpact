/**
 * Outbound delivery for addresses this service does not host.
 *
 * Delivering straight to the world's mail servers needs port 25 open and a
 * server IP with a good reputation, which home connections and most free
 * hosts do not have. So the prototype offers a local "outbox" (nothing leaves
 * the machine) and an SMTP relay (your mail provider or a sending service).
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import nodemailer from "nodemailer";
import type { OutboundConfig } from "./config.js";

export interface OutboundResult {
  accepted: string[];
  rejected: string[];
  /** The Message-ID each recipient actually got, when the sending service changes it. */
  messageIds?: Record<string, string>;
}

export interface OutboundTransport {
  readonly kind: string;
  /**
   * Headers the sending service replaces with its own (Cloudflare sets a new
   * Message-ID and Date). Our DKIM signature must not cover them, or it breaks
   * on the way and the Agent-of header loses its proof.
   */
  readonly replacesHeaders?: readonly string[];
  deliver(raw: Buffer, from: string, to: string[]): Promise<OutboundResult>;
  close?(): void;
}

export class OutboxTransport implements OutboundTransport {
  readonly kind = "outbox";
  private n = 0;
  constructor(private readonly dir: string) {
    mkdirSync(dir, { recursive: true });
  }
  async deliver(raw: Buffer, from: string, to: string[]): Promise<OutboundResult> {
    const name = `${new Date().toISOString().replace(/[:.]/g, "-")}-${++this.n}.eml`;
    const envelope = `X-Outbox-Envelope-From: ${from}\r\nX-Outbox-Envelope-To: ${to.join(", ")}\r\n`;
    writeFileSync(join(this.dir, name), Buffer.concat([Buffer.from(envelope), raw]));
    return { accepted: to, rejected: [] };
  }
}

export class RelayTransport implements OutboundTransport {
  readonly kind = "relay";
  private readonly t: ReturnType<typeof nodemailer.createTransport>;
  constructor(cfg: Extract<OutboundConfig, { type: "relay" }>) {
    const secure = cfg.secure ?? false;
    this.t = nodemailer.createTransport({
      host: cfg.host,
      port: cfg.port ?? (secure ? 465 : 587),
      secure,
      requireTLS: !secure,
      ...(cfg.user ? { auth: { user: cfg.user, pass: cfg.password ?? "" } } : {}),
    });
  }
  async deliver(raw: Buffer, from: string, to: string[]): Promise<OutboundResult> {
    const info = await this.t.sendMail({ envelope: { from, to }, raw });
    const flat = (xs: unknown[] | undefined) => (xs ?? []).map((x) => (typeof x === "string" ? x : (x as { address: string }).address));
    return { accepted: flat(info.accepted as unknown[]), rejected: flat(info.rejected as unknown[]) };
  }
  close(): void {
    this.t.close();
  }
}

export class NoTransport implements OutboundTransport {
  readonly kind = "none";
  async deliver(_raw: Buffer, _from: string, to: string[]): Promise<OutboundResult> {
    return { accepted: [], rejected: to };
  }
}

export function makeTransport(cfg: OutboundConfig, dataDir: string): OutboundTransport {
  if (cfg.type === "relay") return new RelayTransport(cfg);
  if (cfg.type === "none") return new NoTransport();
  return new OutboxTransport(join(dataDir, "outbox"));
}
