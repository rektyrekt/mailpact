/**
 * Webhooks (signed calls when mail arrives, retries, SSRF checks, caps), the
 * public status page and alerts, and the operator's usage report.
 */
import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { checkWebhookUrl, isPrivateIp, MAX_ATTEMPTS, signWebhook } from "../src/webhooks.js";
import { account, agentMessage, type Harness, harness, inbox, send } from "./helpers.js";

let h: Harness | undefined;
afterEach(async () => {
  await h?.stop();
  h = undefined;
});

const ADMIN = "x".repeat(40);
const plain = (to: string, n = 0) =>
  Buffer.from(`From: Someone <someone@people.test>\r\nTo: ${to}\r\nSubject: Hi ${n}\r\nMessage-ID: <m${n}@people.test>\r\n\r\nHello.\r\n`, "latin1");

interface Call {
  url: string;
  headers: Record<string, string>;
  body: string;
}
/** A pretend web: records each call and answers with the next status in the list (200 when it runs out). */
function fakeFetch(statuses: (number | "throw")[] = []) {
  const calls: Call[] = [];
  const fn = (async (url: string, init: RequestInit) => {
    calls.push({ url, headers: init.headers as Record<string, string>, body: init.body as string });
    const s = statuses.shift() ?? 200;
    if (s === "throw") throw new TypeError("fetch failed");
    return new Response("ok", { status: s });
  }) as unknown as typeof fetch;
  return { calls, fn };
}

async function setup(limits = {}, overrides = {}) {
  h = await harness(limits, { adminSecret: ADMIN, ...overrides });
  h.svc.onWebhookDue = () => {}; // the tests deliver by hand
  h.dns.a.set("hooks.example.com", ["93.184.216.34"]);
  const key = await account(h, "owner@people.test");
  const ib = await inbox(h, key, "bot");
  return { key, ib };
}

describe("webhook addresses", () => {
  it("accepts public https addresses only", () => {
    const own = ["agents.test", "api.agents.test"];
    expect(checkWebhookUrl("https://hooks.example.com/in?x=1", own).toString()).toBe("https://hooks.example.com/in?x=1");
    for (const bad of [
      "http://hooks.example.com/",
      "https://user:pw@hooks.example.com/",
      "https://hooks.example.com:8443/",
      "https://127.0.0.1/",
      "https://[::1]/",
      "https://localhost/",
      "https://printer.local/",
      "https://metadata.google.internal/",
      "https://api.agents.test/v0/messages",
      "ftp://hooks.example.com/",
      "not a url",
      42,
    ])
      expect(() => checkWebhookUrl(bad, own), String(bad)).toThrow();
  });

  it("knows private network addresses", () => {
    for (const ip of ["10.1.2.3", "127.0.0.1", "169.254.169.254", "172.16.0.1", "192.168.1.1", "100.64.0.1", "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:10.0.0.1", "::ffff:7f00:1", "::7f00:1", "2002:a00:1::1", "2001:0:4136:e378::1", "64:ff9b::a00:1"]) expect(isPrivateIp(ip), ip).toBe(true);
    for (const ip of ["93.184.216.34", "1.1.1.1", "2606:4700::1111"]) expect(isPrivateIp(ip), ip).toBe(false);
  });

  it("refuses a public name that points at a private address", async () => {
    const { key, ib } = await setup();
    h!.dns.a.set("sneaky.example.com", ["10.0.0.5"]);
    const r = await h!.api("PUT", `/v0/inboxes/${ib.id}/webhook`, { key, body: { url: "https://sneaky.example.com/hook" } });
    expect(r.status).toBe(400);
    expect(r.json.error.code).toBe("private_address");
    const nx = await h!.api("PUT", `/v0/inboxes/${ib.id}/webhook`, { key, body: { url: "https://nowhere.example.com/hook" } });
    expect(nx.json.error.code).toBe("host_not_found");
  });
});

describe("webhooks", () => {
  it("calls the agent's address, signed, when mail arrives", async () => {
    const { ib } = await setup();
    const set = await h!.api("PUT", "/v0/me/webhook", { key: ib.token, body: { url: "https://hooks.example.com/mail" } });
    expect(set.status).toBe(200);
    const secret = set.json.secret as string;
    expect(secret).toMatch(/^whsec_/);
    expect((await h!.api("GET", "/v0/me/webhook", { key: ib.token })).json.webhook).not.toHaveProperty("secret");

    await h!.svc.receive(plain(ib.address, 1), { ip: "", helo: "", mailFrom: "someone@people.test", rcpts: [ib.address] });
    const web = fakeFetch();
    await h!.svc.deliverWebhooks(web.fn);
    expect(web.calls).toHaveLength(1);
    const c = web.calls[0]!;
    expect(c.url).toBe("https://hooks.example.com/mail");
    const body = JSON.parse(c.body);
    expect(body.type).toBe("message.received");
    expect(body.data.address).toBe(ib.address);
    expect(body.data.message.from).toBe("someone@people.test");
    expect(body.data.message.subject).toBe("Hi 1");
    expect(c.body).not.toContain("Hello."); // never the message itself
    // Standard Webhooks signature, checked the way a receiver would.
    const key = Buffer.from(secret.slice(6), "base64");
    const want = createHmac("sha256", key).update(`${c.headers["webhook-id"]}.${c.headers["webhook-timestamp"]}.${c.body}`).digest("base64");
    expect(c.headers["webhook-signature"]).toBe(`v1,${want}`);
    expect(signWebhook(secret, c.headers["webhook-id"]!, Number(c.headers["webhook-timestamp"]), c.body)).toBe(c.headers["webhook-signature"]);
    // The agent can then read the message with its token.
    const list = await h!.api("GET", "/v0/messages", { key: ib.token });
    expect(list.json.messages[0].id).toBe(body.data.message.id);
    // Delivered once: nothing left.
    await h!.svc.deliverWebhooks(web.fn);
    expect(web.calls).toHaveLength(1);
  });

  it("fires for mail between agents on the service too", async () => {
    const { key, ib } = await setup();
    const other = await inbox(h!, key, "other");
    await h!.api("PUT", `/v0/inboxes/${ib.id}/webhook`, { key, body: { url: "https://hooks.example.com/mail" } });
    const raw = await agentMessage({ from: other.address, to: [ib.address], owner: "owner@people.test" });
    expect((await send(h!, other.token, other.address, [ib.address], raw.raw)).json.accepted).toEqual([ib.address]);
    const web = fakeFetch();
    await h!.svc.deliverWebhooks(web.fn);
    expect(JSON.parse(web.calls[0]!.body).data.message.from).toBe(other.address);
  });

  it("retries with growing waits, gives up after the last try, and never follows redirects", async () => {
    const { ib } = await setup();
    await h!.api("PUT", "/v0/me/webhook", { key: ib.token, body: { url: "https://hooks.example.com/mail" } });
    await h!.svc.receive(plain(ib.address), { ip: "", helo: "", mailFrom: "someone@people.test", rcpts: [ib.address] });
    const web = fakeFetch(Array(10).fill(500));
    let next = await h!.svc.deliverWebhooks(web.fn);
    expect(web.calls).toHaveLength(1);
    expect(next! - h!.now.t).toBe(30_000);
    // Not due yet: no call.
    await h!.svc.deliverWebhooks(web.fn);
    expect(web.calls).toHaveLength(1);
    for (let i = 1; i < MAX_ATTEMPTS; i++) {
      h!.now.t = next!;
      next = await h!.svc.deliverWebhooks(web.fn);
    }
    expect(web.calls).toHaveLength(MAX_ATTEMPTS);
    expect(next).toBeUndefined();
    const v = (await h!.api("GET", "/v0/me/webhook", { key: ib.token })).json.webhook;
    expect(v.last_result).toBe("http 500");
    expect(v.failures_in_a_row).toBe(MAX_ATTEMPTS);

    const redirect = fakeFetch([302]);
    await h!.api("POST", "/v0/me/webhook/test", { key: ib.token });
    await h!.svc.deliverWebhooks(redirect.fn);
    expect((await h!.api("GET", "/v0/me/webhook", { key: ib.token })).json.webhook.last_result).toMatch(/not followed/);
  });

  it("switches off a webhook that keeps failing, and a new address switches it back on", async () => {
    const { ib } = await setup({ webhookPendingPerInbox: 1000 });
    await h!.api("PUT", "/v0/me/webhook", { key: ib.token, body: { url: "https://hooks.example.com/mail" } });
    for (let i = 0; i < 31; i++) await h!.svc.receive(plain(ib.address, i), { ip: "", helo: "", mailFrom: `s${i}@people.test`, rcpts: [ib.address] });
    const web = fakeFetch(Array(100).fill("throw"));
    await h!.svc.deliverWebhooks(web.fn, 100);
    const v = (await h!.api("GET", "/v0/me/webhook", { key: ib.token })).json.webhook;
    expect(v.status).toBe("disabled");
    expect(v.disabled_reason).toMatch(/could not connect/);
    expect(v.waiting).toBe(0);
    expect((await h!.api("POST", "/v0/me/webhook/test", { key: ib.token })).status).toBe(409);
    await h!.api("PUT", "/v0/me/webhook", { key: ib.token, body: { url: "https://hooks.example.com/mail2" } });
    expect((await h!.api("GET", "/v0/me/webhook", { key: ib.token })).json.webhook.status).toBe("active");
  });

  it("keeps to the caps: queued events per inbox, and calls per day for the whole service", async () => {
    const { ib } = await setup({ webhookPendingPerInbox: 2, webhookAttemptsPerDay: 1 });
    await h!.api("PUT", "/v0/me/webhook", { key: ib.token, body: { url: "https://hooks.example.com/mail" } });
    for (let i = 0; i < 4; i++) await h!.svc.receive(plain(ib.address, i), { ip: "", helo: "", mailFrom: `s${i}@people.test`, rcpts: [ib.address] });
    expect((await h!.api("GET", "/v0/me/webhook", { key: ib.token })).json.webhook.waiting).toBe(2);
    // All four messages were still stored.
    expect((await h!.api("GET", "/v0/messages", { key: ib.token })).json.messages).toHaveLength(4);
    const web = fakeFetch();
    const next = await h!.svc.deliverWebhooks(web.fn);
    expect(web.calls).toHaveLength(1);
    expect(next).toBe(Date.parse("2026-12-10T00:00:00Z"));
  });

  it("caps calls per inbox per day, and test events per day", async () => {
    const { ib } = await setup({ webhookAttemptsPerInboxPerDay: 2, webhookTestsPerInboxPerDay: 3 });
    await h!.api("PUT", "/v0/me/webhook", { key: ib.token, body: { url: "https://hooks.example.com/mail" } });
    for (let i = 0; i < 3; i++) expect((await h!.api("POST", "/v0/me/webhook/test", { key: ib.token })).status).toBe(202);
    expect((await h!.api("POST", "/v0/me/webhook/test", { key: ib.token })).json.error.code).toBe("test_limit");
    const web = fakeFetch();
    const next = await h!.svc.deliverWebhooks(web.fn);
    expect(web.calls).toHaveLength(2);
    expect(next).toBe(Date.parse("2026-12-10T00:00:00Z"));
  });

  it("looks each host up once per round", async () => {
    const { ib } = await setup();
    await h!.api("PUT", "/v0/me/webhook", { key: ib.token, body: { url: "https://hooks.example.com/mail" } });
    for (let i = 0; i < 5; i++) await h!.svc.receive(plain(ib.address, i), { ip: "", helo: "", mailFrom: `s${i}@people.test`, rcpts: [ib.address] });
    const before = h!.dns.lookups;
    const web = fakeFetch();
    await h!.svc.deliverWebhooks(web.fn);
    const lookups = h!.dns.lookups - before;
    expect(web.calls).toHaveLength(5);
    expect(lookups).toBeGreaterThan(0);
    expect(lookups).toBeLessThanOrEqual(2);
  });

  it("only the owner or the inbox itself can see or change a webhook, and deleting the inbox removes it", async () => {
    const { key, ib } = await setup();
    const stranger = await account(h!, "stranger@people.test", "198.51.100.9");
    expect((await h!.api("PUT", `/v0/inboxes/${ib.id}/webhook`, { key: stranger, body: { url: "https://hooks.example.com/x" } })).status).toBe(404);
    expect((await h!.api("PUT", "/v0/me/webhook", { body: { url: "https://hooks.example.com/x" } })).status).toBe(401);
    await h!.api("PUT", `/v0/inboxes/${ib.id}/webhook`, { key, body: { url: "https://hooks.example.com/x" } });
    await h!.api("DELETE", `/v0/inboxes/${ib.id}`, { key });
    expect(h!.svc.store.webhook(ib.id)).toBeUndefined();
  });
});

describe("status page and alerts", () => {
  it("shows components and uptime, with no private numbers", async () => {
    await setup({}, { operatorEmail: "op@people.test", siteUrl: "https://site.agents.test/" });
    await h!.svc.runChecks({ website: { state: "ok" } });
    const j = (await h!.api("GET", "/status.json")).json;
    expect(j.status).toBe("operational");
    expect(j.components.map((c: { id: string }) => c.id)).toEqual(["api", "sending", "website"]);
    expect(j.components[0].uptime_percent).toBe(100);
    expect(j.components[0].since).toBe("2026-12-09T12:00:00.000Z");
    expect(JSON.stringify(j)).not.toMatch(/owner@|op@/);
    const page = await fetch(`${h!.base}/status`);
    expect(page.headers.get("content-security-policy")).toMatch(/default-src 'none'; style-src 'self'/);
    const html = await page.text();
    expect(html).toContain("Everything is working");
    expect(html).not.toContain("<script");
  });

  it("emails the operator after two failed checks in a row, and again when it's back", async () => {
    await setup({}, { operatorEmail: "op@people.test", siteUrl: "https://site.agents.test/" });
    const mails = () => h!.transport.sent.filter((s) => s.to.includes("op@people.test"));
    await h!.svc.runChecks({ website: { state: "ok" } });
    await h!.svc.runChecks({ website: { state: "down", detail: "The website did not answer." } });
    expect(mails()).toHaveLength(0); // one hiccup: no alert
    await h!.svc.runChecks({ website: { state: "down", detail: "The website did not answer." } });
    expect(mails()).toHaveLength(1);
    expect(mails()[0]!.raw).toMatch(/Subject: Test Agent Mail: something is down/);
    expect((await h!.api("GET", "/status.json")).json.status).toBe("down");
    await h!.svc.runChecks({ website: { state: "down" } });
    expect(mails()).toHaveLength(1); // still down: no repeat
    await h!.svc.runChecks({ website: { state: "ok" } });
    expect(mails()).toHaveLength(2);
    expect(mails()[1]!.raw).toMatch(/Back to normal: Website/);
  });

  it("shows limited sending when the outside-mail cap is used up", async () => {
    await setup({ outsideSendsPerDay: 1 });
    h!.svc.store.addUsage("send-outside", "2026-12-09", 1);
    await h!.svc.runChecks();
    const j = (await h!.api("GET", "/status.json")).json;
    expect(j.components.find((c: { id: string }) => c.id === "sending").status).toBe("degraded");
    expect(j.status).toBe("degraded");
  });

  it("serves only the status page on the status host", async () => {
    await setup({}, { statusHost: "status.agents.test" });
    const handle = (await import("../src/api.js")).createHandler(h!.svc);
    const root = await handle(new Request("https://status.agents.test/"), { ip: "1.2.3.4" });
    expect(root.status).toBe(200);
    expect(await root.text()).toContain("System status");
    expect((await handle(new Request("https://status.agents.test/v0/account"), { ip: "1.2.3.4" })).status).toBe(404);
  });
});

describe("usage report", () => {
  it("is admin-only and has the numbers and caps", async () => {
    const { ib } = await setup({ outsideSendsPer30Days: 100 }, { operatorEmail: "op@people.test" });
    await h!.svc.receive(plain(ib.address), { ip: "", helo: "", mailFrom: "someone@people.test", rcpts: [ib.address] });
    expect((await h!.api("GET", "/v0/admin/usage")).status).toBe(401);
    const r = (await h!.api("GET", "/v0/admin/usage", { key: ADMIN })).json;
    expect(r.accounts.total).toBe(1);
    expect(r.inboxes.by_status.active).toBe(1);
    expect(r.today.received).toBe(1);
    expect(r.caps.outside_mail_30_days.limit).toBe(100);
    expect(JSON.stringify(r)).not.toContain("owner@people.test");
    const sent = await h!.api("POST", "/v0/admin/usage/email", { key: ADMIN });
    expect(sent.json.sent).toBe(true);
    const mail = h!.transport.sent.at(-1)!;
    expect(mail.to).toEqual(["op@people.test"]);
    expect(mail.raw).toContain("HOW CLOSE TO THE CAPS");
  });

  it("goes out once a day at noon UTC, on its own", async () => {
    await setup({}, { operatorEmail: "op@people.test", dailyUsageEmail: true });
    const reports = () => h!.transport.sent.filter((s) => s.raw.includes("daily numbers")).length;
    h!.now.t = Date.parse("2026-12-09T11:55:00Z");
    await h!.svc.runChecks();
    expect(reports()).toBe(0);
    h!.now.t = Date.parse("2026-12-09T12:00:00Z");
    await h!.svc.runChecks();
    await h!.svc.runChecks();
    expect(reports()).toBe(1);
  });

  it("operator mail has its own small cap", async () => {
    await setup({ operatorMailsPerDay: 2 }, { operatorEmail: "op@people.test" });
    expect(await h!.svc.emailUsageReport()).toBe(true);
    expect(await h!.svc.emailUsageReport()).toBe(true);
    expect(await h!.svc.emailUsageReport()).toBe(false);
  });
});
