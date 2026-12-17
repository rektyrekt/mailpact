/**
 * The safety limits added in the security review: money caps (outside mail in
 * any 30 days, service mail per day), storage caps and retention, per-network
 * limits that IPv6 can't dodge, invite codes that never show up in logs,
 * security headers, and the Worker's front door.
 */
import { afterEach, describe, expect, it } from "vitest";
import { ipBucket } from "../src/util.js";
import { gate } from "../src/worker-gate.js";
import { account, agentMessage, type Harness, harness, inbox, send } from "./helpers.js";

let h: Harness | undefined;
afterEach(async () => {
  await h?.stop();
  h = undefined;
});

const plain = (to: string, n = 0, body = "Hello there.") =>
  Buffer.from(`From: Someone <someone@people.test>\r\nTo: ${to}\r\nSubject: Hi ${n}\r\nMessage-ID: <m${n}@people.test>\r\n\r\n${body}\r\n`, "latin1");
const receive = (to: string, n = 0, body?: string) => h!.svc.receive(plain(to, n, body), { ip: "", helo: "", mailFrom: `someone${n}@people.test`, rcpts: [to] });

describe("per-network limits", () => {
  it("treats a whole IPv6 /64 as one network", () => {
    expect(ipBucket("2001:db8:1:2:aaaa::1")).toBe("2001:db8:1:2::/64");
    expect(ipBucket("2001:db8:1:2:bbbb:cccc:dddd:eeee")).toBe("2001:db8:1:2::/64");
    expect(ipBucket("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(ipBucket("203.0.113.9")).toBe("203.0.113.9");
  });

  it("one IPv6 user can't dodge the sign-up limit by changing addresses", async () => {
    h = await harness({ signupsPerIpPerDay: 2 });
    for (let i = 0; i < 2; i++) expect((await h.api("POST", "/v0/accounts", { body: { owner_email: `p${i}@people.test` }, ip: `2001:db8:1:2::${i + 1}` })).status).toBe(201);
    const r = await h.api("POST", "/v0/accounts", { body: { owner_email: "p9@people.test" }, ip: "2001:db8:1:2:ffff::9" });
    expect(r.json.error.code).toBe("signup_limit");
  });

  it("limits sign-ups naming the same email, and respects people who opted out", async () => {
    h = await harness({ signupsPerOwnerPerDay: 1 });
    expect((await h.api("POST", "/v0/accounts", { body: { owner_email: "victim@people.test" }, ip: "192.0.2.1" })).status).toBe(201);
    expect((await h.api("POST", "/v0/accounts", { body: { owner_email: "victim@people.test" }, ip: "192.0.2.2" })).json.error.code).toBe("owner_limit");
    h.svc.store.optOut("quiet@people.test", Date.now());
    expect((await h.api("POST", "/v0/accounts", { body: { owner_email: "quiet@people.test" }, ip: "192.0.2.3" })).json.error.code).toBe("owner_opted_out");
  });

  it("open sign-ups need a solved proof-of-work", async () => {
    h = await harness();
    const r = await h.api("POST", "/v0/accounts", { body: { owner_email: "p@people.test", challenge: "x", nonce: "y" } });
    expect(r.json.error.code).toBe("bad_proof_of_work");
  });
});

describe("money caps", () => {
  it("stops outside mail at the 30-day cap, counting confirmation codes too", async () => {
    h = await harness({ outsideSendsPer30Days: 4 });
    const key = await account(h, "owner@people.test"); // 1 confirmation code
    const a = await inbox(h, key, "bot");
    for (let i = 0; i < 3; i++) {
      const m = await agentMessage({ from: a.address, to: [`f${i}@x.test`], owner: "owner@people.test" });
      expect((await send(h, a.token, a.address, [`f${i}@x.test`], m.raw)).status).toBe(200);
    }
    const m = await agentMessage({ from: a.address, to: ["late@x.test"], owner: "owner@people.test" });
    expect((await send(h, a.token, a.address, ["late@x.test"], m.raw)).json.error.code).toBe("service_monthly_limit");
    // A new sign-up would need a confirmation email: refused before anything is created.
    expect((await h.api("POST", "/v0/accounts", { body: { owner_email: "new@people.test" }, ip: "192.0.2.9" })).json.error.code).toBe("service_busy");
    // Still capped 20 days later; free again once the old sends are 30 days back.
    h.now.t += 20 * 86_400_000;
    expect((await send(h, a.token, a.address, ["late@x.test"], m.raw)).json.error.code).toBe("service_monthly_limit");
    h.now.t += 10 * 86_400_000;
    expect((await send(h, a.token, a.address, ["late@x.test"], m.raw)).status).toBe(200);
  });

  it("caps service mail per day, so sign-ups can't be used to mail-bomb people", async () => {
    h = await harness({ systemMailsPerDay: 2 });
    for (let i = 0; i < 2; i++) expect((await h.api("POST", "/v0/accounts", { body: { owner_email: `p${i}@people.test` }, ip: `192.0.2.${i + 1}` })).status).toBe(201);
    const sentBefore = h.transport.sent.length;
    expect((await h.api("POST", "/v0/accounts", { body: { owner_email: "p3@people.test" }, ip: "192.0.2.30" })).json.error.code).toBe("service_busy");
    expect(h.transport.sent.length).toBe(sentBefore);
  });
});

describe("storage caps and retention", () => {
  it("refuses mail for a full inbox (temporarily) until the owner deletes some", async () => {
    h = await harness({ maxStoredBytesPerInbox: 2000 });
    const key = await account(h, "owner@people.test");
    const a = await inbox(h, key, "small");
    expect((await receive(a.address, 1, "x".repeat(800))).delivered).toEqual([a.address]);
    const full = await receive(a.address, 2, "x".repeat(800));
    expect(full.refused[a.address]).toMatch(/full/);
    expect(h.svc.checkRecipient(a.address, "", 1500)?.code).toBe(452);
    const list = await h.api("GET", "/v0/messages", { key: a.token });
    expect((await h.api("DELETE", `/v0/messages/${list.json.messages[0].id}`, { key: a.token })).status).toBe(204);
    expect((await receive(a.address, 3, "x".repeat(800))).delivered).toEqual([a.address]);
  });

  it("caps all stored mail and the mail received per day, service-wide", async () => {
    h = await harness({ receivesPerDay: 2 });
    const key = await account(h, "owner@people.test");
    const a = await inbox(h, key, "busy");
    await receive(a.address, 1);
    await receive(a.address, 2);
    expect((await receive(a.address, 3)).refused[a.address]).toMatch(/too much mail today/);
    await h.stop();
    h = await harness({ maxStoredBytes: 2000 });
    const key2 = await account(h, "owner@people.test");
    const b = await inbox(h, key2, "b");
    expect((await receive(b.address, 1, "x".repeat(800))).delivered).toHaveLength(1);
    expect((await receive(b.address, 2, "x".repeat(800))).refused[b.address]).toMatch(/storage is full/);
  });

  it("deletes mail older than the retention period", async () => {
    h = await harness({ retentionDays: 30 });
    const key = await account(h, "owner@people.test");
    const a = await inbox(h, key, "keeper");
    await receive(a.address, 1);
    expect(h.svc.store.storedBytes(a.id)).toBeGreaterThan(0);
    h.now.t += 31 * 86_400_000;
    expect((await h.api("GET", "/v0/messages", { key: a.token })).json.messages).toEqual([]);
    expect(h.svc.store.storedBytes(a.id)).toBe(0);
    expect(h.svc.store.storedBytes()).toBe(0);
  });

  it("deleting an inbox deletes its mail", async () => {
    h = await harness();
    const key = await account(h, "owner@people.test");
    const a = await inbox(h, key, "gone");
    await receive(a.address, 1);
    expect((await h.api("DELETE", `/v0/inboxes/${a.id}`, { key })).status).toBe(200);
    expect(h.svc.store.storedBytes()).toBe(0);
  });
});

describe("invite codes", () => {
  const ADMIN = "a".repeat(40);
  it("can be emailed instead of shown, and unused ones can be revoked", async () => {
    h = await harness({}, { signups: "invite", adminSecret: ADMIN });
    const r = await h.api("POST", "/v0/admin/invites", { key: ADMIN, body: { count: 2, email_to: "op@people.test" } });
    expect(r.status).toBe(201);
    expect(r.text).not.toContain("mps_invite_");
    const mail = h.transport.sent.at(-1)!;
    expect(mail.to).toEqual(["op@people.test"]);
    const codes = mail.raw.match(/mps_invite_[A-Za-z0-9_-]+/g)!;
    expect(codes).toHaveLength(2);
    expect((await h.api("POST", "/v0/accounts", { body: { owner_email: "p@people.test", invite: codes[0] } })).status).toBe(201);
    expect((await h.api("POST", "/v0/admin/invites/revoke", { key: ADMIN })).json.revoked).toBe(1);
    expect((await h.api("POST", "/v0/accounts", { body: { owner_email: "q@people.test", invite: codes[1] }, ip: "192.0.2.77" })).json.error.code).toBe("invalid_invite");
  });

  it("cancels the codes when the email can't be sent", async () => {
    h = await harness({}, { signups: "invite", adminSecret: ADMIN });
    h.transport.refuse.add("nobody@people.test");
    const r = await h.api("POST", "/v0/admin/invites", { key: ADMIN, body: { count: 1, email_to: "nobody@people.test" } });
    expect(r.json.error.code).toBe("not_sent");
    expect(h.svc.store.invites().every((i) => i.used_by === "revoked")).toBe(true);
  });
});

describe("security headers", () => {
  it("are on every answer, and raw messages download instead of opening", async () => {
    h = await harness();
    for (const path of ["/", "/nope"]) {
      const res = await fetch(`${h.base}${path}`);
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("strict-transport-security")).toMatch(/max-age/);
      expect(res.headers.get("content-security-policy")).toMatch(/default-src 'none'/);
      expect(res.headers.get("x-frame-options")).toBe("DENY");
    }
    const key = await account(h, "owner@people.test");
    const a = await inbox(h, key, "reader");
    await receive(a.address, 1, "<script>alert(1)</script>");
    const id = (await h.api("GET", "/v0/messages", { key: a.token })).json.messages[0].id;
    const raw = await fetch(`${h.base}/v0/messages/${id}/raw`, { headers: { authorization: `Bearer ${a.token}` } });
    expect(raw.headers.get("content-disposition")).toBe("attachment");
    expect(raw.headers.get("content-security-policy")).toMatch(/default-src 'none'/);
  });
});

describe("the Worker's front door", () => {
  const limiter = (max: number) => {
    const seen = new Map<string, number>();
    return { limit: async ({ key }: { key: string }) => ({ success: (seen.set(key, (seen.get(key) ?? 0) + 1).get(key) ?? 0) <= max }) };
  };
  const req = (path: string, ip = "203.0.113.5", method = "GET") => new Request(`https://api.example.test${path}`, { method, headers: { "cf-connecting-ip": ip } });

  it("never lets the public reach the incoming-mail doorway", async () => {
    expect((await gate(req("/v0/inbound/raw", undefined, "POST"), {}))?.status).toBe(404);
  });

  it("rate-limits each network, and sign-ups much more", async () => {
    const env = { RATE_LIMIT: limiter(3), SIGNUP_LIMIT: limiter(1) };
    expect(await gate(req("/v0/accounts", "2001:db8::1", "POST"), env)).toBeUndefined();
    expect((await gate(req("/v0/accounts", "2001:db8::2", "POST"), env))?.status).toBe(429);
    expect(await gate(req("/healthz", "198.51.100.1"), env)).toBeUndefined();
    expect(await gate(req("/healthz", "2001:db8::3"), env)).toBeUndefined();
    expect((await gate(req("/healthz", "2001:db8::4"), env))?.status).toBe(429);
  });
});
