/**
 * A very small Amazon Web Services client: just the calls the service needs
 * for custom domains (Amazon SES for sending and receiving, S3 to pick up
 * received mail). It uses only fetch() and Web Crypto, so it runs the same on
 * Node and on Cloudflare Workers, with no AWS SDK.
 *
 * Requests are signed with AWS Signature Version 4:
 * https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_sigv-create-signed-request.html
 */

export interface AwsCredentials {
  accessKeyId: string;
  secretAccessKey: string;
}

type Fetch = (input: Request) => Promise<Response>;

const enc = new TextEncoder();

function hex(buf: ArrayBuffer): string {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function sha256Hex(data: Uint8Array<ArrayBuffer> | string): Promise<string> {
  return hex(await crypto.subtle.digest("SHA-256", typeof data === "string" ? enc.encode(data) : data));
}

async function hmac(key: Uint8Array<ArrayBuffer> | ArrayBuffer, data: string): Promise<ArrayBuffer> {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return crypto.subtle.sign("HMAC", k, enc.encode(data));
}

/** RFC 3986 encoding, as SigV4 wants it (keeps A-Z a-z 0-9 - _ . ~). */
function uriEncode(s: string, keepSlash: boolean): string {
  return [...enc.encode(s)]
    .map((b) => {
      const c = String.fromCharCode(b);
      if (/[A-Za-z0-9\-_.~]/.test(c) || (keepSlash && c === "/")) return c;
      return `%${b.toString(16).toUpperCase().padStart(2, "0")}`;
    })
    .join("");
}

export interface SignInput {
  method: string;
  url: string;
  headers?: Record<string, string>;
  body?: Uint8Array<ArrayBuffer> | string;
  service: string;
  region: string;
  /** For tests: the time to sign at. */
  now?: Date;
  /** S3 wants the payload hash in a header. */
  contentSha256Header?: boolean;
}

/** The headers to add to a request so AWS accepts it. */
export async function signV4(creds: AwsCredentials, input: SignInput): Promise<Record<string, string>> {
  const url = new URL(input.url);
  const now = input.now ?? new Date();
  const amzDate = now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const day = amzDate.slice(0, 8);
  const payloadHash = await sha256Hex(input.body ?? "");
  const headers: Record<string, string> = { ...(input.headers ?? {}), host: url.host, "x-amz-date": amzDate };
  if (input.contentSha256Header) headers["x-amz-content-sha256"] = payloadHash;
  const names = Object.keys(headers)
    .map((h) => h.toLowerCase())
    .sort();
  const lower: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) lower[k.toLowerCase()] = String(v).trim().replace(/\s+/g, " ");
  const canonicalHeaders = names.map((n) => `${n}:${lower[n]}\n`).join("");
  const signedHeaders = names.join(";");
  const query = [...url.searchParams.entries()]
    .map(([k, v]) => [uriEncode(k, false), uriEncode(v, false)] as const)
    .sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : 1) : a[0] < b[0] ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");
  // S3 paths are used as given (one encoding); other services encode them twice.
  const path = input.service === "s3" ? url.pathname : url.pathname.split("/").map((p) => uriEncode(p, false)).join("/");
  const canonical = [input.method.toUpperCase(), path || "/", query, canonicalHeaders, signedHeaders, payloadHash].join("\n");
  const scope = `${day}/${input.region}/${input.service}/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, await sha256Hex(canonical)].join("\n");
  let key: ArrayBuffer = await hmac(enc.encode(`AWS4${creds.secretAccessKey}`), day);
  for (const part of [input.region, input.service, "aws4_request"]) key = await hmac(key, part);
  const signature = hex(await hmac(key, toSign));
  const out: Record<string, string> = { ...headers };
  delete out.host;
  out.authorization = `AWS4-HMAC-SHA256 Credential=${creds.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return out;
}

export class AwsError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface SesSettings extends AwsCredentials {
  region: string;
  /** S3 bucket SES writes received mail into. */
  bucket: string;
  /** Only objects under this prefix are ever read (default "inbound/"). */
  prefix: string;
  /** The SNS topic SES announces new mail on. Notifications from any other topic are ignored. */
  topicArn: string;
}

/** Identity status, as far as the service cares. */
export type IdentityState = "ready" | "pending" | "failed" | "missing";

function b64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** The base64 body of a PEM private key (what SES "bring your own DKIM" wants). */
export function pemBody(pem: string): string {
  return pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
}

export class SesClient {
  private readonly fetch: Fetch;
  constructor(
    readonly s: SesSettings,
    fetchImpl?: Fetch,
  ) {
    this.fetch = fetchImpl ?? ((r) => fetch(r));
  }

  private async call(service: "ses" | "s3", method: string, url: string, body?: string | Uint8Array<ArrayBuffer>, headers: Record<string, string> = {}): Promise<Response> {
    const signed = await signV4(this.s, { method, url, headers, ...(body !== undefined ? { body } : {}), service, region: this.s.region, contentSha256Header: service === "s3" });
    const res = await this.fetch(new Request(url, { method, headers: signed, ...(body !== undefined ? { body } : {}), signal: AbortSignal.timeout(20_000) }));
    if (res.ok) return res;
    const text = await res.text().catch(() => "");
    let code = `http_${res.status}`;
    let message = text.slice(0, 300);
    try {
      const j = JSON.parse(text) as { message?: string; Message?: string };
      code = res.headers.get("x-amzn-errortype")?.split(":")[0] ?? code;
      message = j.message ?? j.Message ?? message;
    } catch {
      code = /<Code>([^<]+)<\/Code>/.exec(text)?.[1] ?? code;
      message = /<Message>([^<]+)<\/Message>/.exec(text)?.[1] ?? message;
    }
    throw new AwsError(res.status, code, message);
  }

  private get sesBase(): string {
    return `https://email.${this.s.region}.amazonaws.com/v2/email`;
  }

  /** Where a custom domain's MX record must point so SES receives its mail. */
  get inboundMxHost(): string {
    return `inbound-smtp.${this.s.region}.amazonaws.com`;
  }

  /**
   * Register a customer domain with SES, signing with the domain's own DKIM
   * key ("bring your own DKIM"), so the DNS record the customer already added
   * for us is the one SES checks. Safe to call again.
   */
  async registerDomain(domain: string, selector: string, privatePem: string): Promise<IdentityState> {
    const state = await this.domainState(domain);
    if (state !== "missing") return state;
    try {
      const res = await this.call(
        "ses",
        "POST",
        `${this.sesBase}/identities`,
        JSON.stringify({ EmailIdentity: domain, DkimSigningAttributes: { DomainSigningSelector: selector, DomainSigningPrivateKey: pemBody(privatePem) } }),
        { "content-type": "application/json" },
      );
      const j = (await res.json()) as { VerifiedForSendingStatus?: boolean };
      return j.VerifiedForSendingStatus ? "ready" : "pending";
    } catch (e) {
      if (e instanceof AwsError && e.code === "AlreadyExistsException") return this.domainState(domain);
      throw e;
    }
  }

  async domainState(domain: string): Promise<IdentityState> {
    try {
      const res = await this.call("ses", "GET", `${this.sesBase}/identities/${encodeURIComponent(domain)}`);
      const j = (await res.json()) as { VerifiedForSendingStatus?: boolean; VerificationStatus?: string; DkimAttributes?: { Status?: string } };
      if (j.VerifiedForSendingStatus) return "ready";
      const st = j.VerificationStatus ?? j.DkimAttributes?.Status;
      return st === "FAILED" ? "failed" : "pending";
    } catch (e) {
      if (e instanceof AwsError && (e.status === 404 || e.code === "NotFoundException")) return "missing";
      throw e;
    }
  }

  async removeDomain(domain: string): Promise<void> {
    try {
      await this.call("ses", "DELETE", `${this.sesBase}/identities/${encodeURIComponent(domain)}`);
    } catch (e) {
      if (e instanceof AwsError && (e.status === 404 || e.code === "NotFoundException")) return;
      throw e;
    }
  }

  /** Send a finished (already DKIM-signed) message to these envelope recipients. */
  async sendRaw(raw: Uint8Array, from: string, to: string[]): Promise<string> {
    const res = await this.call(
      "ses",
      "POST",
      `${this.sesBase}/outbound-emails`,
      JSON.stringify({ FromEmailAddress: from, Destination: { ToAddresses: to }, Content: { Raw: { Data: b64(raw) } } }),
      { "content-type": "application/json" },
    );
    return ((await res.json()) as { MessageId?: string }).MessageId ?? "";
  }

  private objectUrl(key: string): string {
    if (!key.startsWith(this.s.prefix) || key.includes("..")) throw new AwsError(400, "bad_key", "Not one of our received-mail objects");
    return `https://${this.s.bucket}.s3.${this.s.region}.amazonaws.com/${key.split("/").map((p) => uriEncode(p, false)).join("/")}`;
  }

  async getObject(key: string, maxBytes: number): Promise<Uint8Array<ArrayBuffer>> {
    const res = await this.call("s3", "GET", this.objectUrl(key));
    const len = Number(res.headers.get("content-length") ?? "0");
    if (len > maxBytes) {
      await res.body?.cancel().catch(() => {});
      throw new AwsError(413, "too_large", `Message too large (limit ${maxBytes} bytes)`);
    }
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.length > maxBytes) throw new AwsError(413, "too_large", `Message too large (limit ${maxBytes} bytes)`);
    return buf;
  }

  async deleteObject(key: string): Promise<void> {
    await this.call("s3", "DELETE", this.objectUrl(key));
  }
}
