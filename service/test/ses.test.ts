/**
 * Custom domains through Amazon SES, against a fake AWS (no network, no account).
 */
import { afterEach, describe, expect, it } from "vitest";
import { SesClient, type SesSettings, signV4 } from "../src/aws.js";
import { DomainRoutingTransport, handleSesNotification, SesDomainProvider, SesTransport } from "../src/ses.js";
import { account, agentMessage, type Harness, harness, inbox, send } from "./helpers.js";

const SECRET = "s".repeat(40);
const SETTINGS: SesSettings = {
  region: "us-east-1",
  accessKeyId: "AKIDTEST",
  secretAccessKey: "secret-test",
  bucket: "cb-inbound-test",
  prefix: "inbound/",
  topicArn: "arn:aws:sns:us-east-1:123456789012:carrierbots-inbound",
};

/** Just enough of SES v2 and S3 for the service, kept in memory. */
class FakeAws {
  identities = new Map<string, { selector: string; key: string; ready: boolean }>();
  objects = new Map<string, Uint8Array>();
  sent: { from: string; to: string[]; raw: string }[] = [];
  rejectSends = false;
  calls: string[] = [];
  fetch = async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    this.calls.push(`${req.method} ${url.host}${url.pathname}`);
    if (!/^AWS4-HMAC-SHA256 Credential=AKIDTEST\//.test(req.headers.get("authorization") ?? "")) return new Response("{}", { status: 403 });
    const json = (status: number, body: unknown, type?: string) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...(type ? { "x-amzn-errortype": type } : {}) } });
    if (url.host === "email.us-east-1.amazonaws.com") {
      const id = decodeURIComponent(url.pathname.split("/identities/")[1] ?? "");
      if (req.method === "GET" && id) {
        const i = this.identities.get(id);
        return i ? json(200, { VerifiedForSendingStatus: i.ready, VerificationStatus: i.ready ? "SUCCESS" : "PENDING" }) : json(404, { message: "not found" }, "NotFoundException");
      }
      if (req.method === "DELETE" && id) {
        this.identities.delete(id);
        return json(200, {});
      }
      if (req.method === "POST" && url.pathname === "/v2/email/identities") {
        const b = (await req.json()) as { EmailIdentity: string; DkimSigningAttributes: { DomainSigningSelector: string; DomainSigningPrivateKey: string } };
        if (this.identities.has(b.EmailIdentity)) return json(400, { message: "exists" }, "AlreadyExistsException");
        this.identities.set(b.EmailIdentity, { selector: b.DkimSigningAttributes.DomainSigningSelector, key: b.DkimSigningAttributes.DomainSigningPrivateKey, ready: false });
        return json(200, { VerifiedForSendingStatus: false });
      }
      if (req.method === "POST" && url.pathname === "/v2/email/outbound-emails") {
        const b = (await req.json()) as { FromEmailAddress: string; Destination: { ToAddresses: string[] }; Content: { Raw: { Data: string } } };
        if (this.rejectSends) return json(400, { message: "Email address is not verified." }, "MessageRejected");
        const domain = b.FromEmailAddress.split("@")[1]!;
        if (!this.identities.get(domain)?.ready) return json(400, { message: "not verified" }, "MessageRejected");
        this.sent.push({ from: b.FromEmailAddress, to: b.Destination.ToAddresses, raw: Buffer.from(b.Content.Raw.Data, "base64").toString("latin1") });
        return json(200, { MessageId: "m1" });
      }
    }
    if (url.host === "cb-inbound-test.s3.us-east-1.amazonaws.com") {
      if (!req.headers.get("x-amz-content-sha256")) return new Response("", { status: 400 });
      const key = url.pathname.slice(1);
      if (req.method === "GET") {
        const o = this.objects.get(key);
        return o ? new Response(o as BodyInit, { status: 200, headers: { "content-length": String(o.length) } }) : new Response("<Error><Code>NoSuchKey</Code></Error>", { status: 404 });
      }
      if (req.method === "DELETE") {
        this.objects.delete(key);
        return new Response(null, { status: 204 });
      }
    }
    return new Response("unexpected", { status: 500 });
  };
}

function received(key: string, rcpts: string[], extra: Record<string, unknown> = {}) {
  return JSON.stringify({
    Type: "Notification",
    TopicArn: SETTINGS.topicArn,
    Message: JSON.stringify({
      notificationType: "Received",
      mail: { source: "alice@people.test" },
      receipt: { recipients: rcpts, virusVerdict: { status: "PASS" }, action: { type: "S3", bucketName: SETTINGS.bucket, objectKey: key }, ...extra },
    }),
  });
}

function sesMail(to: string, subject: string): string {
  return [
    "Received: from mail.people.test (mail.people.test [192.0.2.10]) by inbound-smtp.us-east-1.amazonaws.com with SMTP id abc for " + to + "; Thu, 17 Dec 2026 02:00:00 +0000 (UTC)",
    "From: Alice <alice@people.test>",
    `To: ${to}`,
    `Subject: ${subject}`,
    "Date: Thu, 17 Dec 2026 02:00:00 +0000",
    `Message-ID: <${Math.random().toString(36).slice(2)}@people.test>`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "",
    "Hello agent",
    "",
  ].join("\r\n");
}

let h: Harness | undefined;
afterEach(async () => {
  await h?.stop();
  h = undefined;
});

describe("AWS request signing", () => {
  it("matches AWS's published Signature Version 4 example (get-vanilla)", async () => {
    const headers = await signV4(
      { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY" },
      { method: "GET", url: "https://example.amazonaws.com/", service: "service", region: "us-east-1", now: new Date("2015-08-30T12:36:00Z") },
    );
    expect(headers.authorization).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31",
    );
    expect(headers["x-amz-date"]).toBe("20150830T123600Z");
  });

  it("never reads objects outside the received-mail folder", async () => {
    const aws = new FakeAws();
    const ses = new SesClient(SETTINGS, aws.fetch);
    await expect(ses.getObject("secrets/key.txt", 1000)).rejects.toThrow(/Not one of our/);
    await expect(ses.getObject("inbound/../x", 1000)).rejects.toThrow(/Not one of our/);
    expect(aws.calls).toEqual([]);
  });
});

describe("custom domains through Amazon SES", () => {
  async function setup() {
    const aws = new FakeAws();
    const ses = new SesClient(SETTINGS, aws.fetch);
    h = await harness({}, { ses: SETTINGS, inboundSecret: SECRET }, { transport: (cap) => new DomainRoutingTransport("agents.test", cap, new SesTransport(ses)), domainProvider: new SesDomainProvider(ses) });
    return { aws, ses, h };
  }

  it("asks for SES's MX, registers the domain with SES only after the DNS proves ownership, and sends through SES", async () => {
    const { aws, h } = await setup();
    const key = await account(h, "owner@people.test");
    const add = await h.api("POST", "/v0/domains", { key, body: { domain: "theircompany.example" } });
    expect(add.status).toBe(201);
    const recs = add.json.records as { type: string; name: string; value: string; host: string }[];
    expect(recs.find((r) => r.type === "MX")!.value).toBe("inbound-smtp.us-east-1.amazonaws.com");
    expect(recs.find((r) => r.value.startsWith("v=spf1"))!.value).toBe("v=spf1 include:amazonses.com ~all");

    // Nothing reaches AWS before the records are in place.
    expect((await h.api("POST", "/v0/domains/theircompany.example/verify", { key })).json.verified).toBe(false);
    expect(aws.identities.size).toBe(0);

    for (const r of recs) {
      if (r.type === "MX") h.dns.mx.set(r.name, [r.value]);
      else h.dns.txt.set(r.name, [...(h.dns.txt.get(r.name) ?? []), r.value]);
    }
    // DNS is right; SES is still checking the DKIM record.
    const pending = await h.api("POST", "/v0/domains/theircompany.example/verify", { key });
    expect(pending.json.verified).toBe(false);
    expect(pending.json.checks.at(-1)).toMatchObject({ name: "Amazon SES", ok: false, required: true });
    const id = aws.identities.get("theircompany.example")!;
    expect(id.selector).toBe("mps1");
    // The domain's own DKIM key (bring your own DKIM), so the customer's record is the one SES checks.
    expect(h.svc.store.domain("theircompany.example")!.dkim_private_pem.replace(/-----[^-]+-----|\s/g, "")).toBe(id.key);

    id.ready = true;
    const done = await h.api("POST", "/v0/domains/theircompany.example/verify", { key });
    expect(done.json.verified).toBe(true);

    const a = await inbox(h, key, "agent", { domain: "theircompany.example" });
    const m = await agentMessage({ from: a.address, to: ["friend@elsewhere.test"], owner: "owner@people.test" });
    expect((await send(h, a.token, a.address, ["friend@elsewhere.test"], m.raw)).json.accepted).toEqual(["friend@elsewhere.test"]);
    expect(aws.sent).toHaveLength(1);
    expect(aws.sent[0]!.from).toBe("agent@theircompany.example");
    expect(aws.sent[0]!.raw).toMatch(/d=theircompany\.example/);
    // Disclosure headers are still there (they are never optional).
    expect(aws.sent[0]!.raw).toMatch(/^Agent-Of:/im);

    // Mail from the service's own domain still goes the normal way.
    const own = await inbox(h, key, "helper");
    const m2 = await agentMessage({ from: own.address, to: ["friend@elsewhere.test"], owner: "owner@people.test" });
    await send(h, own.token, own.address, ["friend@elsewhere.test"], m2.raw);
    expect(aws.sent).toHaveLength(1);
    expect(h.transport.sent.at(-1)!.from).toBe("helper@agents.test");

    // Deleting the domain removes it from SES too.
    expect((await h.api("DELETE", `/v0/inboxes/${a.id}`, { key })).status).toBeLessThan(300);
    expect((await h.api("DELETE", "/v0/domains/theircompany.example", { key })).status).toBe(200);
    expect(aws.identities.has("theircompany.example")).toBe(false);
  });

  it("reports SES refusals as rejected recipients, not as sent", async () => {
    const { aws, h } = await setup();
    const key = await account(h, "owner@people.test");
    const recs = (await h.api("POST", "/v0/domains", { key, body: { domain: "theircompany.example" } })).json.records as { type: string; name: string; value: string }[];
    for (const r of recs) {
      if (r.type === "MX") h.dns.mx.set(r.name, [r.value]);
      else h.dns.txt.set(r.name, [...(h.dns.txt.get(r.name) ?? []), r.value]);
    }
    await h.api("POST", "/v0/domains/theircompany.example/verify", { key });
    aws.identities.get("theircompany.example")!.ready = true;
    await h.api("POST", "/v0/domains/theircompany.example/verify", { key });
    const a = await inbox(h, key, "agent", { domain: "theircompany.example" });
    aws.rejectSends = true;
    const m = await agentMessage({ from: a.address, to: ["friend@elsewhere.test"], owner: "owner@people.test" });
    const r = await send(h, a.token, a.address, ["friend@elsewhere.test"], m.raw);
    expect(r.json.accepted).toEqual([]);
    expect(r.json.rejected).toEqual(["friend@elsewhere.test"]);
  });

  it("receives mail SES stored in our bucket, then deletes it", async () => {
    const { aws, ses, h } = await setup();
    const key = await account(h, "owner@people.test");
    const recs = (await h.api("POST", "/v0/domains", { key, body: { domain: "theircompany.example" } })).json.records as { type: string; name: string; value: string }[];
    for (const r of recs) {
      if (r.type === "MX") h.dns.mx.set(r.name, [r.value]);
      else h.dns.txt.set(r.name, [...(h.dns.txt.get(r.name) ?? []), r.value]);
    }
    await h.api("POST", "/v0/domains/theircompany.example/verify", { key });
    aws.identities.get("theircompany.example")!.ready = true;
    await h.api("POST", "/v0/domains/theircompany.example/verify", { key });
    const a = await inbox(h, key, "agent", { domain: "theircompany.example" });

    const deliver = (req: Request) => fetch(`${h.base}/v0/inbound/raw`, { method: "POST", headers: req.headers, body: req.body, duplex: "half" } as RequestInit);
    aws.objects.set("inbound/abc123", Buffer.from(sesMail(a.address, "Hi there")));
    const r = await handleSesNotification(received("inbound/abc123", [a.address]), ses, deliver, SECRET, 1_000_000);
    expect(r).toEqual({ status: 200, note: "delivered" });
    expect(aws.objects.size).toBe(0);
    const list = await h.api("GET", "/v0/messages", { key: a.token });
    expect(list.json.messages.map((x: { subject: string }) => x.subject)).toEqual(["Hi there"]);

    // SNS may deliver the same notification twice: the second finds nothing to do.
    expect(await handleSesNotification(received("inbound/abc123", [a.address]), ses, deliver, SECRET, 1_000_000)).toEqual({ status: 200, note: "already handled" });

    // An unknown inbox is refused for good, and the stored copy is removed.
    aws.objects.set("inbound/def", Buffer.from(sesMail("nobody@theircompany.example", "Lost")));
    expect((await handleSesNotification(received("inbound/def", ["nobody@theircompany.example"]), ses, deliver, SECRET, 1_000_000)).status).toBe(200);
    expect(aws.objects.size).toBe(0);

    // Viruses are dropped without being stored.
    aws.objects.set("inbound/v", Buffer.from(sesMail(a.address, "Virus")));
    expect((await handleSesNotification(received("inbound/v", [a.address], { virusVerdict: { status: "FAIL" } }), ses, deliver, SECRET, 1_000_000)).note).toBe("virus, dropped");
    expect((await h.api("GET", "/v0/messages", { key: a.token })).json.messages).toHaveLength(1);
  });

  it("ignores notifications that aren't from our topic or our bucket", async () => {
    const aws = new FakeAws();
    const ses = new SesClient(SETTINGS, aws.fetch);
    const never = async () => {
      throw new Error("must not deliver");
    };
    const other = JSON.parse(received("inbound/x", ["a@b.example"]));
    other.TopicArn = "arn:aws:sns:us-east-1:999999999999:evil";
    expect((await handleSesNotification(JSON.stringify(other), ses, never, SECRET, 1000)).status).toBe(403);
    const msg = JSON.parse(received("inbound/x", ["a@b.example"]));
    const inner = JSON.parse(msg.Message);
    inner.receipt.action.bucketName = "someone-elses-bucket";
    msg.Message = JSON.stringify(inner);
    expect((await handleSesNotification(JSON.stringify(msg), ses, never, SECRET, 1000)).status).toBe(400);
    expect((await handleSesNotification("not json", ses, never, SECRET, 1000)).status).toBe(400);
    expect(aws.calls).toEqual([]);
  });

  it("confirms the SNS subscription only at SNS's own address for our topic", async () => {
    const ses = new SesClient(SETTINGS, new FakeAws().fetch);
    const fetched: string[] = [];
    const f = async (u: string) => {
      fetched.push(u);
      return new Response("ok");
    };
    const sub = (url: string) => JSON.stringify({ Type: "SubscriptionConfirmation", TopicArn: SETTINGS.topicArn, SubscribeURL: url });
    const good = `https://sns.us-east-1.amazonaws.com/?Action=ConfirmSubscription&TopicArn=${encodeURIComponent(SETTINGS.topicArn)}&Token=t`;
    expect((await handleSesNotification(sub("https://evil.example/?Action=ConfirmSubscription"), ses, fetch, SECRET, 1000, f)).status).toBe(400);
    expect((await handleSesNotification(sub("http://sns.us-east-1.amazonaws.com/?Action=ConfirmSubscription"), ses, fetch, SECRET, 1000, f)).status).toBe(400);
    expect((await handleSesNotification(sub(good.replace("carrierbots-inbound", "other")), ses, fetch, SECRET, 1000, f)).status).toBe(400);
    expect(fetched).toEqual([]);
    expect(await handleSesNotification(sub(good), ses, fetch, SECRET, 1000, f)).toEqual({ status: 200, note: "subscribed" });
    expect(fetched).toEqual([good]);
  });
});

describe("SES settings", () => {
  it("turns custom domains off, without stopping the service, when SES settings are missing", async () => {
    const { configFromEnv } = await import("../src/config.js");
    const half = configFromEnv({ MPS_CUSTOM_DOMAINS: "ses", MPS_SES_REGION: "us-east-1" });
    expect(half.allowCustomDomains).toBe(false);
    expect(half.ses).toBeUndefined();
    const full = configFromEnv({
      MPS_CUSTOM_DOMAINS: "ses",
      MPS_SES_REGION: "us-east-1",
      MPS_SES_ACCESS_KEY_ID: "AKID",
      MPS_SES_SECRET_ACCESS_KEY: "x",
      MPS_SES_BUCKET: "carrierbots-inbound-123456789012",
      MPS_SES_TOPIC_ARN: "arn:aws:sns:us-east-1:123456789012:carrierbots-inbound",
    });
    expect(full.allowCustomDomains).toBe(true);
    expect(full.ses).toMatchObject({ region: "us-east-1", prefix: "inbound/" });
    expect(configFromEnv({ MPS_CUSTOM_DOMAINS: "off" }).allowCustomDomains).toBe(false);
  });
});

describe("testing mode", () => {
  it("lets only the operator add domains while custom domains are being tested", async () => {
    h = await harness({}, { customDomainsOperatorOnly: true, operatorEmail: "Operator@People.test" });
    const op = await account(h, "operator@people.test");
    const other = await account(h, "someone@people.test");
    expect((await h.api("POST", "/v0/domains", { key: other, body: { domain: "theirs.example" } })).json.error.code).toBe("custom_domains_off");
    expect((await h.api("POST", "/v0/domains", { key: op, body: { domain: "ours.example" } })).status).toBe(201);
  });
});
