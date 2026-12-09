/**
 * A mailbox behind a small HTTP API. This is the plug-in point for hosted
 * mail services, including a future hosted Mailpact service. The contract
 * (draft, v0) is documented in mcp-server/README.md:
 *
 *   POST {base}/v0/messages              {"from","to":[...],"raw":"<base64>"} -> {"accepted":[],"rejected":[],"id"?}
 *   GET  {base}/v0/messages?limit=&unseen=true                                -> {"messages":[MailboxSummary]}
 *   GET  {base}/v0/messages/{id}/raw                                          -> message/rfc822 bytes
 *   POST {base}/v0/messages/{id}/seen                                         -> 204
 *
 * Every request carries "Authorization: Bearer <token>". The service is
 * expected to DKIM-sign outgoing mail for the agent's domain.
 */
import type { Envelope, ListOptions, Mailbox, MailboxSummary, SendResult } from "./types.js";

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
    const j = (await res.json()) as { accepted?: string[]; rejected?: string[]; id?: string };
    return { accepted: j.accepted ?? [], rejected: j.rejected ?? [], ...(j.id ? { providerId: j.id } : {}) };
  }

  async list(opts: ListOptions): Promise<MailboxSummary[]> {
    const q = new URLSearchParams({ limit: String(opts.limit), ...(opts.unseenOnly ? { unseen: "true" } : {}) });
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
