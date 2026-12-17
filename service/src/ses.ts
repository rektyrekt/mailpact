/**
 * Custom domains through Amazon SES, for deployments (like Cloudflare) whose
 * own mail system only serves the service's own domain.
 *
 * Sending: mail from a customer domain goes out through SES; everything else
 * keeps using the deployment's normal transport.
 *
 * Receiving: the customer's MX points at SES. An SES receipt rule stores each
 * message in our S3 bucket and announces it on our SNS topic, which calls
 * POST /v0/inbound/ses. We then fetch the message from our own bucket (that
 * fetch, signed with our key, is what proves the mail is real: a forged
 * notification can only name an object that isn't there), hand it to the
 * service like any other incoming mail, and delete it.
 */
import { AwsError, SesClient } from "./aws.js";
import type { Domain } from "./db.js";
import type { DomainMailProvider } from "./service.js";
import type { OutboundResult, OutboundTransport } from "./transport.js";
import { connectionInfo } from "./worker-email.js";

export class SesDomainProvider implements DomainMailProvider {
  readonly name = "Amazon SES";
  constructor(private readonly ses: SesClient) {}
  async register(d: Domain): Promise<"ready" | "pending" | "failed" | "missing"> {
    let state = await this.ses.registerDomain(d.name, d.dkim_selector, d.dkim_private_pem);
    if (state === "failed") {
      // A failed identity may hold an older key (an earlier claim); start it again with this one.
      await this.ses.removeDomain(d.name);
      state = await this.ses.registerDomain(d.name, d.dkim_selector, d.dkim_private_pem);
    }
    return state;
  }
  remove(name: string): Promise<void> {
    return this.ses.removeDomain(name);
  }
}

export class SesTransport implements OutboundTransport {
  readonly kind = "ses";
  constructor(private readonly ses: SesClient) {}
  async deliver(raw: Uint8Array, from: string, to: string[]): Promise<OutboundResult> {
    try {
      await this.ses.sendRaw(raw, from, to);
      return { accepted: to, rejected: [] };
    } catch (e) {
      // MessageRejected: SES won't send this one (for example while the account is still in the sandbox).
      if (e instanceof AwsError && e.code === "MessageRejected") {
        console.log(`Amazon SES refused mail from ${from}: ${e.message}`);
        return { accepted: [], rejected: to };
      }
      throw e;
    }
  }
}

/** Mail from the service's own domain uses `main`; mail from any other (customer) domain uses `custom`. */
export class DomainRoutingTransport implements OutboundTransport {
  constructor(
    private readonly serviceDomain: string,
    private readonly main: OutboundTransport,
    private readonly custom: OutboundTransport,
  ) {}
  get kind(): string {
    return this.main.kind;
  }
  deliver(raw: Uint8Array, from: string, to: string[]): Promise<OutboundResult> {
    const domain = from.split("@").pop()!.toLowerCase();
    return (domain === this.serviceDomain.toLowerCase() ? this.main : this.custom).deliver(raw as never, from, to);
  }
}

interface SnsMessage {
  Type?: string;
  TopicArn?: string;
  Message?: string;
  SubscribeURL?: string;
}

interface SesReceived {
  notificationType?: string;
  mail?: { source?: string };
  receipt?: {
    recipients?: string[];
    virusVerdict?: { status?: string };
    action?: { type?: string; bucketName?: string; objectKey?: string };
  };
}

/** What to answer SNS: 200 = done (or nothing to do), 500 = try again later. */
export interface SesInboundResult {
  status: number;
  note: string;
}

/**
 * Handle one SNS call to POST /v0/inbound/ses.
 * `deliver` posts the message to the service's /v0/inbound/raw doorway.
 */
export async function handleSesNotification(
  body: string,
  ses: SesClient,
  deliver: (req: Request) => Promise<Response>,
  inboundSecret: string,
  maxBytes: number,
  fetchImpl: (url: string) => Promise<Response> = (u) => fetch(u),
): Promise<SesInboundResult> {
  let msg: SnsMessage;
  try {
    msg = JSON.parse(body) as SnsMessage;
  } catch {
    return { status: 400, note: "not JSON" };
  }
  if (msg.TopicArn !== ses.s.topicArn) return { status: 403, note: "unknown topic" };

  if (msg.Type === "SubscriptionConfirmation") {
    // Confirm only our own topic, and only at SNS's own address in our region.
    let url: URL;
    try {
      url = new URL(msg.SubscribeURL ?? "");
    } catch {
      return { status: 400, note: "bad SubscribeURL" };
    }
    if (url.protocol !== "https:" || url.hostname !== `sns.${ses.s.region}.amazonaws.com` || url.searchParams.get("Action") !== "ConfirmSubscription" || url.searchParams.get("TopicArn") !== ses.s.topicArn)
      return { status: 400, note: "bad SubscribeURL" };
    const res = await fetchImpl(url.toString());
    await res.body?.cancel().catch(() => {});
    return res.ok ? { status: 200, note: "subscribed" } : { status: 502, note: `confirm failed (${res.status})` };
  }
  if (msg.Type !== "Notification") return { status: 200, note: "ignored" };

  let n: SesReceived;
  try {
    n = JSON.parse(msg.Message ?? "") as SesReceived;
  } catch {
    return { status: 400, note: "bad message" };
  }
  if (n.notificationType !== "Received") return { status: 200, note: "ignored" };
  const action = n.receipt?.action;
  const key = action?.objectKey ?? "";
  if (action?.type !== "S3" || action.bucketName !== ses.s.bucket || !key.startsWith(ses.s.prefix)) return { status: 400, note: "not our bucket" };
  const rcpts = (n.receipt?.recipients ?? []).filter((r) => typeof r === "string" && r.includes("@")).slice(0, 50);

  let raw: Uint8Array<ArrayBuffer>;
  try {
    raw = await ses.getObject(key, maxBytes);
  } catch (e) {
    if (e instanceof AwsError && (e.status === 404 || e.code === "NoSuchKey")) return { status: 200, note: "already handled" };
    if (e instanceof AwsError && e.status === 413) {
      await ses.deleteObject(key).catch(() => {});
      return { status: 200, note: "too large, dropped" };
    }
    return { status: 500, note: `could not fetch: ${(e as Error).message}` };
  }
  // A message SES found a virus in is never stored.
  if (n.receipt?.virusVerdict?.status === "FAIL" || !rcpts.length) {
    await ses.deleteObject(key).catch(() => {});
    return { status: 200, note: rcpts.length ? "virus, dropped" : "no recipients" };
  }
  // SES's own Received header (the first one) names the sending server.
  const { ip, helo } = connectionInfo(raw);
  const res = await deliver(
    new Request("https://service.internal/v0/inbound/raw", {
      method: "POST",
      headers: {
        authorization: `Bearer ${inboundSecret}`,
        "content-type": "message/rfc822",
        "x-envelope-from": n.mail?.source ?? "",
        "x-envelope-to": rcpts.join(","),
        ...(ip ? { "x-remote-ip": ip } : {}),
        ...(helo ? { "x-remote-helo": helo } : {}),
      },
      body: raw,
    }),
  );
  await res.body?.cancel().catch(() => {});
  // Daily limits and errors: keep the object so SNS's retry can deliver it later.
  if (res.status === 429 || res.status >= 500) return { status: 500, note: `try later (${res.status})` };
  // Delivered, or refused for good (unknown inbox, blocked sender): either way we are done with it.
  await ses.deleteObject(key).catch(() => {});
  return { status: 200, note: res.ok ? "delivered" : `refused (${res.status})` };
}
