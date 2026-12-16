/**
 * Pieces of the free deployment: incoming mail over HTTPS (POST
 * /v0/inbound/raw), own domains switched off, a service-wide cap on outside
 * mail, and invite-only sign-ups.
 */
import { afterEach, describe, expect, it } from "vitest";
import { generateKeyPairSync, createPublicKey } from "node:crypto";
import { configFromEnv } from "../src/config.js";
import { dkimKeyFromPem, recordsFor } from "../src/dns.js";
import { account, agentMessage, type Harness, harness, inbox, send } from "./helpers.js";

const SECRET = "s".repeat(40);
let h: Harness;
afterEach(async () => {
  const running = h;
  h = undefined as unknown as Harness; // so a test that starts no service doesn't stop the last one twice
  await running?.stop();
});

function plainMail(from: string, to: string, subject: string, text: string): string {
  return `From: ${from}\r\nTo: ${to}\r\nSubject: ${subject}\r\nDate: Fri, 11 Dec 2026 12:00:00 +0000\r\nMessage-ID: <${Math.random().toString(36).slice(2)}@people.test>\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${text}\r\n`;
}

async function inbound(base: string, raw: string, env: { from: string; to: string; ip?: string }, secret = SECRET) {
  const res = await fetch(`${base}/v0/inbound/raw`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${secret}`,
      "content-type": "message/rfc822",
      "x-envelope-from": env.from,
      "x-envelope-to": env.to,
      ...(env.ip ? { "x-remote-ip": env.ip } : {}),
    },
    body: Buffer.from(raw, "latin1"),
  });
  return { status: res.status, json: (await res.json()) as any };
}

describe("incoming mail over HTTP", () => {
  it("is closed unless a secret is configured, and checks the secret", async () => {
    h = await harness();
    expect((await inbound(h.base, plainMail("a@people.test", "x@agents.test", "hi", "hi"), { from: "a@people.test", to: "x@agents.test" })).status).toBe(404);
    await h.stop();
    h = await harness({}, { inboundSecret: SECRET });
    const wrong = await inbound(h.base, "x", { from: "a@people.test", to: "x@agents.test" }, "t".repeat(40));
    expect(wrong.status).toBe(401);
  });

  it("delivers to real inboxes, refuses unknown ones permanently and daily limits temporarily", async () => {
    h = await harness({ receivesPerSenderPerDay: 1 }, { inboundSecret: SECRET });
    const key = await account(h, "owner@people.test");
    const a = await inbox(h, key, "inbox");
    const ok = await inbound(h.base, plainMail("Ann <ann@people.test>", a.address, "Hello", "hi"), { from: "ann@people.test", to: a.address, ip: "192.0.2.10" });
    expect(ok.status).toBe(200);
    expect(ok.json.delivered).toEqual([a.address]);
    const listed = (await h.api("GET", "/v0/messages", { key: a.token })).json.messages;
    expect(listed[0].subject).toBe("Hello");
    const unknown = await inbound(h.base, plainMail("ann@people.test", "nobody@agents.test", "hi", "hi"), { from: "ann@people.test", to: "nobody@agents.test" });
    expect(unknown.status).toBe(422);
    const again = await inbound(h.base, plainMail("ann@people.test", a.address, "Again", "hi"), { from: "ann@people.test", to: a.address });
    expect(again.status).toBe(429);
  });

  it("keeps the message intact, so DKIM still verifies without the sender's IP address", async () => {
    h = await harness({}, { inboundSecret: SECRET });
    const own = h.svc.store.domain("agents.test")!;
    const dkim = recordsFor(h.svc.cfg, own).find((r) => r.name.includes("_domainkey"))!;
    h.dns.txt.set(dkim.name.toLowerCase().replace(/\.$/, ""), [dkim.value]);
    const key = await account(h, "owner@people.test");
    const a = await inbox(h, key, "sender");
    const b = await inbox(h, key, "receiver");
    // A signs mail to the outside world; it comes back in through the HTTP doorway.
    const m = await agentMessage({ from: a.address, to: ["friend@elsewhere.test"], owner: "owner@people.test" });
    await send(h, a.token, a.address, ["friend@elsewhere.test"], m.raw);
    const signed = h.transport.sent.at(-1)!.raw;
    const r = await inbound(h.base, signed, { from: a.address, to: b.address });
    expect(r.status).toBe(200);
    const id = (await h.api("GET", "/v0/messages", { key: b.token })).json.messages[0].id;
    const raw = (await h.api("GET", `/v0/messages/${id}/raw`, { key: b.token })).text;
    const ar = /^Authentication-Results:([^]*?)\r\n(?=\S)/m.exec(raw)![1]!;
    expect(ar).toMatch(/dkim=pass/);
    expect(ar).toMatch(/dmarc=pass/);
  });
});

describe("own domains switched off", () => {
  it("explains that this deployment only offers addresses on the service domain", async () => {
    h = await harness({}, { allowCustomDomains: false });
    const key = await account(h, "owner@people.test");
    const r = await h.api("POST", "/v0/domains", { key, body: { domain: "example.org" } });
    expect(r.status).toBe(403);
    expect(r.json.error.code).toBe("custom_domains_off");
  });
});

describe("service-wide cap on outside mail", () => {
  it("stops outside sends at the cap for everyone, but keeps local mail and confirmation codes flowing", async () => {
    h = await harness({ outsideSendsPerDay: 2 });
    const key = await account(h, "owner@people.test"); // confirmation code: 1 outside message
    const a = await inbox(h, key, "helper");
    const b = await inbox(h, key, "buddy");
    const first = await agentMessage({ from: a.address, to: ["friend@elsewhere.test"], owner: "owner@people.test" });
    expect((await send(h, a.token, a.address, ["friend@elsewhere.test"], first.raw)).json.accepted).toEqual(["friend@elsewhere.test"]);
    const second = await agentMessage({ from: a.address, to: ["friend@elsewhere.test"], owner: "owner@people.test" });
    const r = await send(h, a.token, a.address, ["friend@elsewhere.test"], second.raw);
    expect(r.status).toBe(429);
    expect(r.json.error.code).toBe("service_daily_limit");
    const local = await agentMessage({ from: a.address, to: [b.address], owner: "owner@people.test" });
    expect((await send(h, a.token, a.address, [b.address], local.raw)).json.accepted).toEqual([b.address]);
    // A new account still gets its confirmation code past the cap.
    await account(h, "other@people.test");
    expect(h.transport.codeFor("other@people.test")).toMatch(/^\d{6}$/);
    // Next UTC day, outside mail works again.
    h.now.t += 24 * 3600 * 1000;
    const third = await agentMessage({ from: a.address, to: ["friend@elsewhere.test"], owner: "owner@people.test" });
    expect((await send(h, a.token, a.address, ["friend@elsewhere.test"], third.raw)).json.accepted).toEqual(["friend@elsewhere.test"]);
  });
});

describe("invite-only sign-ups", () => {
  const ADMIN = "a".repeat(40);
  it("needs an unused invite for people and agents, and invites come from the admin route", async () => {
    h = await harness({}, { signups: "invite", adminSecret: ADMIN });
    expect((await h.api("GET", "/")).json.signups).toBe("invite");
    const none = await h.api("POST", "/v0/accounts", { body: { owner_email: "owner@people.test" } });
    expect(none.status).toBe(403);
    expect(none.json.error.code).toBe("invite_required");
    expect((await h.api("POST", "/v0/agent-signup", { body: { owner_email: "owner@people.test", local_part: "bot" } })).json.error.code).toBe("invite_required");

    expect((await h.api("POST", "/v0/admin/invites", { body: { count: 2 } })).status).toBe(401);
    expect((await h.api("POST", "/v0/admin/invites", { key: "b".repeat(40), body: { count: 2 } })).status).toBe(401);
    const made = await h.api("POST", "/v0/admin/invites", { key: ADMIN, body: { count: 2, note: "for Sam" } });
    expect(made.status).toBe(201);
    const [one, two] = made.json.invites as string[];
    expect(one).toMatch(/^mps_invite_/);

    const ok = await h.api("POST", "/v0/accounts", { body: { owner_email: "owner@people.test", invite: one } });
    expect(ok.status).toBe(201);
    const again = await h.api("POST", "/v0/accounts", { body: { owner_email: "second@people.test", invite: one } });
    expect(again.json.error.code).toBe("invalid_invite");
    const list = (await h.api("GET", "/v0/admin/invites", { key: ADMIN })).json.invites;
    expect(list).toHaveLength(2);
    expect(list.filter((i: any) => i.used_by)).toHaveLength(1);
    expect(list[0].note).toBe("for Sam");
    expect(JSON.stringify(list)).not.toContain(two);
  });

  it("keeps the admin routes closed without a secret", async () => {
    h = await harness({}, { signups: "invite" });
    expect((await h.api("POST", "/v0/admin/invites", { key: "a".repeat(40), body: {} })).status).toBe(404);
    expect(h.svc.createInvite()).toMatch(/^mps_invite_/);
  });
});

describe("DKIM key given from outside", () => {
  it("uses MPS_DKIM_PRIVATE_KEY on the first start instead of making one", async () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const pub = createPublicKey(privateKey).export({ type: "spki", format: "der" }).toString("base64");
    // Secrets stored on one line keep working: "\n" turns back into line breaks.
    expect(configFromEnv({ MPS_DKIM_PRIVATE_KEY: pem.replace(/\n/g, "\\n") }).dkimPrivateKey).toBe(pem);
    h = await harness({}, { dkimPrivateKey: pem });
    expect(h.svc.store.domain("agents.test")!.dkim_public_b64).toBe(pub);
  });

  it("refuses a key that isn't RSA", () => {
    const { privateKey } = generateKeyPairSync("ed25519");
    expect(() => dkimKeyFromPem(privateKey.export({ type: "pkcs8", format: "pem" }).toString())).toThrow(/RSA/);
  });
});
