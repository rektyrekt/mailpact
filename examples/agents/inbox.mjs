/**
 * A tiny client for one inbox on a Mailpact agent mail service.
 *
 * It speaks the four calls every Mailpact mail service offers ("provider
 * contract v0") plus GET /v0/me. Nothing else: no SDK, just fetch().
 *
 * Settings come from environment variables, so no secret lives in code:
 *   MAILPACT_API    the service, for example https://api.mailpact.dpdns.org
 *   MAILPACT_TOKEN  this inbox's token (mps_inbox_...), shown once when the inbox was made
 */
export class Inbox {
  constructor({ api = process.env.MAILPACT_API, token = process.env.MAILPACT_TOKEN } = {}) {
    if (!api || !token) throw new Error("Set MAILPACT_API and MAILPACT_TOKEN (see examples/agents/README.md)");
    this.api = api.replace(/\/+$/, "");
    this.token = token;
  }

  async call(method, path, body) {
    const res = await fetch(this.api + path, {
      method,
      headers: { authorization: `Bearer ${this.token}`, ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (res.status === 204) return {};
    const type = res.headers.get("content-type") ?? "";
    const out = type.includes("json") ? await res.json() : new Uint8Array(await res.arrayBuffer());
    if (!res.ok) throw new Error(`${method} ${path}: ${out.error?.message ?? res.status}`);
    return out;
  }

  /** Who am I: address, owner, limits, and the name the service uses when it checks incoming mail. */
  me() {
    return this.call("GET", "/v0/me");
  }

  /** Sends a finished message (the exact bytes, which the service DKIM-signs). */
  send(from, to, raw) {
    return this.call("POST", "/v0/messages", { from, to, raw: Buffer.from(raw, "binary").toString("base64") });
  }

  /** Newest first: id, from, subject, date, seen. */
  async list({ unseen = false, limit = 20 } = {}) {
    return (await this.call("GET", `/v0/messages?limit=${limit}${unseen ? "&unseen=true" : ""}`)).messages;
  }

  /** The message exactly as received, with the service's own Authentication-Results on top. */
  raw(id) {
    return this.call("GET", `/v0/messages/${encodeURIComponent(id)}/raw`);
  }

  markSeen(id) {
    return this.call("POST", `/v0/messages/${encodeURIComponent(id)}/seen`);
  }

  /** The public signing keys a domain on this service publishes (for checking signed intents). */
  async keysFor(domain) {
    const res = await fetch(`${this.api}/v0/policy/${encodeURIComponent(domain)}/mailpact-keys.json`);
    return res.ok ? res.json() : null;
  }
}
