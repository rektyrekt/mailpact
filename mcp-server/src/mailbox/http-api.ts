/**
 * A mailbox behind a small HTTP API. This is the plug-in point for hosted
 * mail services, including a future hosted Mailpact service. The contract
 * (draft, v0) is documented in mcp-server/README.md:
 *
 *   POST {base}/v0/messages              {"from","to":[...],"raw":"<base64>"} -> {"accepted":[],"rejected":[],"id"?}
 *   GET  {base}/v0/messages?limit=&unseen=true&q=&before=                     -> {"messages":[MailboxSummary]}
 *        (q: words in sender, subject or text; before: a message id, for older mail. Optional for providers.)
 *   GET  {base}/v0/messages/{id}/raw                                          -> message/rfc822 bytes
 *   POST {base}/v0/messages/{id}/seen                                         -> 204
 *   GET  {base}/v0/me (optional)                                              -> {"disclosure_line"?: boolean, ...}
 *
 * A send may answer {"held":[...]} instead: the owner approves it first.
 *
 * Every request carries "Authorization: Bearer <token>". The service is
 * expected to DKIM-sign outgoing mail for the agent's domain.
 */
import type { Envelope, ListOptions, Mailbox, MailboxSummary, OwnerSettings, ProviderStatus, SendResult } from "./types.js";

export interface HttpApiMailboxOptions {
  /** HTTPS base URL, e.g. https://api.mail.example. */
  baseUrl: string;
  token: string;
  fetch?: typeof globalThis.fetch;
}

export class HttpApiMailbox implements Mailbox {
  readonly kind = "http-api";
  private readonly base: string;
  private readonly doFetch: typeof globalThis.fetch;
  constructor(private readonly opts: HttpApiMailboxOptions) {
    const u = new URL(opts.baseUrl);
    const local = u.hostname === "localhost" || u.hostname === "127.0.0.1";
    if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) throw new Error("The mailbox API must use HTTPS");
    this.base = opts.baseUrl.replace(/\/+$/, "");
    this.doFetch = opts.fetch ?? globalThis.fetch;
  }

  private async call(path: string, init: RequestInit = {}): Promise<Response> {
    const res = await this.doFetch(`${this.base}${path}`, {
      ...init,
      redirect: "error",
      headers: { authorization: `Bearer ${this.opts.token}`, ...(init.headers as Record<string, string> | undefined) },
    });
    if (!res.ok) throw new Error(`${init.method ?? "GET"} ${path} returned HTTP ${res.status}`);
    return res;
  }

  async send(raw: string, envelope: Envelope): Promise<SendResult> {
    const res = await this.call("/v0/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...envelope, raw: Buffer.from(raw, "binary").toString("base64") }),
    });
    const j = (await res.json()) as { accepted?: string[]; rejected?: string[]; id?: string; held?: string[]; message_ids?: unknown };
    const ids =
      j.message_ids && typeof j.message_ids === "object"
        ? Object.fromEntries(Object.entries(j.message_ids as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === "string"))
        : {};
    return {
      accepted: j.accepted ?? [],
      rejected: j.rejected ?? [],
      ...(j.id ? { providerId: j.id } : {}),
      ...(Array.isArray(j.held) && j.held.length ? { held: j.held } : {}),
      ...(Object.keys(ids).length ? { messageIds: ids } : {}),
    };
  }

  private settings?: { at: number; value: OwnerSettings };
  /** From GET /v0/me (optional in the contract), cached for a minute. Errors mean "no settings". */
  async ownerSettings(): Promise<OwnerSettings> {
    if (this.settings && Date.now() - this.settings.at < 60_000) return this.settings.value;
    let value: OwnerSettings = {};
    try {
      const j = (await (await this.call("/v0/me")).json()) as { disclosure_line?: unknown };
      if (typeof j.disclosure_line === "boolean") value = { disclosureLine: j.disclosure_line };
    } catch {
      // A provider without /v0/me: defaults apply.
    }
    this.settings = { at: Date.now(), value };
    return value;
  }

  /** From GET /v0/me: the provider's own limits and whether the owner has confirmed. Not cached. */
  async providerStatus(): Promise<ProviderStatus | undefined> {
    try {
      const j = (await (await this.call("/v0/me")).json()) as {
        owner_confirmed?: unknown;
        send_only_to?: unknown;
        usage?: { sent?: unknown; limit?: unknown; resets_at?: unknown };
      };
      const u = j.usage ?? {};
      const s: ProviderStatus = {
        ...(typeof j.owner_confirmed === "boolean" ? { ownerConfirmed: j.owner_confirmed } : {}),
        ...(Array.isArray(j.send_only_to) ? { sendOnlyTo: j.send_only_to.filter((x): x is string => typeof x === "string") } : {}),
        ...(typeof u.sent === "number" ? { sentToday: u.sent } : {}),
        ...(typeof u.limit === "number" ? { dailyLimit: u.limit } : {}),
        ...(typeof u.resets_at === "string" ? { resetsAt: u.resets_at } : {}),
      };
      return Object.keys(s).length ? s : undefined;
    } catch {
      return undefined;
    }
  }

  async list(opts: ListOptions): Promise<MailboxSummary[]> {
    const q = new URLSearchParams({
      limit: String(opts.limit),
      ...(opts.unseenOnly ? { unseen: "true" } : {}),
      ...(opts.query ? { q: opts.query } : {}),
      ...(opts.before ? { before: opts.before } : {}),
    });
    const j = (await (await this.call(`/v0/messages?${q}`)).json()) as { messages?: MailboxSummary[] };
    return (j.messages ?? []).map((m) => ({ ...m, id: String(m.id), seen: Boolean(m.seen) }));
  }

  async fetchRaw(id: string): Promise<Uint8Array> {
    return new Uint8Array(await (await this.call(`/v0/messages/${encodeURIComponent(id)}/raw`)).arrayBuffer());
  }

  async markSeen(id: string): Promise<void> {
    await this.call(`/v0/messages/${encodeURIComponent(id)}/seen`, { method: "POST" });
  }
}
