/**
 * The web inbox: sign-in by emailed link, session cookie, what an owner sees,
 * held mail, owner pause, the disclosure-line setting, and the safety rules
 * (own origin only, other sites can't act, other owners' inboxes are hidden).
 */
import { readFileSync } from "node:fs";
import { createIntent, generateSigningKey } from "mailpact";
import { afterEach, describe, expect, it } from "vitest";
import { WEB_ASSETS } from "../src/web-assets.js";
import { SESSION_COOKIE } from "../src/web.js";
import { type Harness, account, agentMessage, harness, inbox, send } from "./helpers.js";

let h: Harness | undefined;
afterEach(async () => {
  await h?.stop();
  h = undefined;
});

async function start(limits = {}, overrides = {}) {
  h = await harness(limits, overrides);
  // The web inbox answers only on its own address: in tests, "localhost" (the API stays on 127.0.0.1).
  WEB = h.base.replace("127.0.0.1", "localhost");
  (h.svc.cfg as { webOrigin?: string }).webOrigin = WEB;
  return h;
}
let WEB = "";

async function web(method: string, path: string, opts: { cookie?: string; body?: unknown; origin?: string | null; ip?: string; contentType?: string } = {}) {
  const res = await fetch(`${WEB}${path}`, {
    method,
    headers: {
      ...(opts.cookie ? { cookie: `${SESSION_COOKIE}=${opts.cookie}` } : {}),
      ...(opts.body !== undefined ? { "content-type": opts.contentType ?? "application/json" } : {}),
      ...(opts.origin === null ? {} : { origin: opts.origin ?? WEB }),
      "x-forwarded-for": opts.ip ?? "198.51.100.9",
    },
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  });
  const text = await res.text();
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: res.status, json, text, headers: res.headers };
}

async function login(email: string) {
  const r = await web("POST", "/web/login", { body: { email } });
  await h!.svc.idle(); // the link is emailed after the answer
  return r;
}

function linkFor(to: string): string {
  const m = [...h!.transport.sent].reverse().find((s) => s.to.includes(to) && s.raw.includes("/inbox/login#"));
  return /\/inbox\/login#([A-Za-z0-9_-]+)/.exec(m?.raw ?? "")?.[1] ?? "";
}

async function signIn(email: string): Promise<string> {
  expect((await login(email)).status).toBe(200);
  const r = await web("POST", "/web/login/finish", { body: { token: linkFor(email) } });
  expect(r.status).toBe(200);
  const cookie = r.headers.get("set-cookie") ?? "";
  expect(cookie).toMatch(/HttpOnly/);
  expect(cookie).toMatch(/Secure/);
  expect(cookie).toMatch(/SameSite=Strict/);
  expect(cookie).toMatch(/Path=\//);
  expect(cookie).not.toMatch(/Domain=/i);
  return new RegExp(`${SESSION_COOKIE}=([^;]+)`).exec(cookie)![1]!;
}

describe("web inbox", () => {
  it("serves the page with a strict policy, only on its own address", async () => {
    await start();
    const p = await web("GET", "/inbox", { origin: null });
    expect(p.status).toBe(200);
    expect(p.headers.get("content-type")).toMatch(/text\/html/);
    const csp = p.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toContain("unsafe");
    expect(p.text).not.toMatch(/<script>|https?:\/\/(?!www\.w3\.org)/); // no inline script, nothing from other sites
    expect((await web("GET", "/inbox/app.js", { origin: null })).status).toBe(200);
    expect((await web("GET", "/inbox/figtree.woff2", { origin: null })).headers.get("content-type")).toBe("font/woff2");
    // The API is not served on the web inbox's address...
    expect((await web("GET", "/v0/account", { origin: null })).status).toBe(404);
    // ...and the web inbox is not served on the API's address.
    (h!.svc.cfg as { webOrigin?: string }).webOrigin = "https://app.agents.test";
    expect((await web("GET", "/inbox", { origin: null })).status).toBe(404);
  });

  it("the packed web files match web/ (run npm run web after editing)", () => {
    expect(WEB_ASSETS["app.js"]).toBe(readFileSync(new URL("../web/app.js", import.meta.url), "utf8"));
    expect(WEB_ASSETS["app.css"]).toBe(readFileSync(new URL("../web/app.css", import.meta.url), "utf8"));
    expect(WEB_ASSETS["index.html"]).toBe(readFileSync(new URL("../web/index.html", import.meta.url), "utf8"));
  });

  it("signs in with a one-time emailed link and shows only the owner's agents", async () => {
    await start();
    const key = await account(h!, "owner@people.test");
    const a = await inbox(h!, key, "scheduler");
    const otherKey = await account(h!, "someone@people.test", "198.51.100.2");
    await inbox(h!, otherKey, "theirs");

    // Unknown address: same answer, no mail.
    const before = h!.transport.sent.length;
    const unknown = await login("nobody@people.test");
    expect(unknown.status).toBe(200);
    expect(h!.transport.sent.length).toBe(before);

    expect((await web("GET", "/web/me")).status).toBe(401);
    const cookie = await signIn("owner@people.test");
    // The link works once.
    expect((await web("POST", "/web/login/finish", { body: { token: linkFor("owner@people.test") } })).status).toBe(400);

    const me = await web("GET", "/web/me", { cookie });
    expect(me.json.email).toBe("owner@people.test");
    expect(me.json.inboxes.map((i: { address: string }) => i.address)).toEqual([a.address]);

    // Someone else's inbox is invisible.
    const theirs = h!.svc.store.inboxesOf(h!.svc.store.accountsOfOwner("someone@people.test")[0]!.id)[0]!;
    expect((await web("GET", `/web/inboxes/${theirs.id}/messages`, { cookie })).status).toBe(404);
    expect((await web("POST", `/web/inboxes/${theirs.id}/pause`, { cookie, body: {} })).status).toBe(404);

    // Signing out ends the session.
    expect((await web("POST", "/web/logout", { cookie, body: {} })).status).toBe(200);
    expect((await web("GET", "/web/me", { cookie })).status).toBe(401);
  });

  it("links expire after 15 minutes and sessions after 7 days", async () => {
    await start();
    await account(h!, "owner@people.test");
    await login("owner@people.test");
    h!.now.t += 16 * 60_000;
    expect((await web("POST", "/web/login/finish", { body: { token: linkFor("owner@people.test") } })).status).toBe(400);
    const cookie = await signIn("owner@people.test");
    h!.now.t += 8 * 86_400_000;
    expect((await web("GET", "/web/me", { cookie })).status).toBe(401);
  });

  it("limits sign-in emails per address and per network", async () => {
    await start({ webLoginsPerEmailPerDay: 2, webLoginsPerIpPerDay: 4 });
    await account(h!, "owner@people.test");
    const count = () => h!.transport.sent.filter((s) => s.raw.includes("/inbox/login#")).length;
    for (let i = 0; i < 3; i++) await login("owner@people.test");
    expect(count()).toBe(2);
    expect((await web("POST", "/web/login", { body: { email: "owner@people.test" } })).status).toBe(200);
    expect((await web("POST", "/web/login", { body: { email: "owner@people.test" } })).json.error.code).toBe("login_limit");
  });

  it("sign-in mail has its own daily budget and never eats sign-up mail", async () => {
    await start({ webLoginMailsPerDay: 1, systemMailsPerDay: 3 });
    await account(h!, "owner@people.test");
    await account(h!, "second@people.test", "198.51.100.2");
    const count = () => h!.transport.sent.filter((s) => s.raw.includes("/inbox/login#")).length;
    await login("owner@people.test");
    const r = await login("second@people.test"); // over the login budget: same answer, no mail
    expect(r.status).toBe(200);
    expect(count()).toBe(1);
    // Sign-up mail still has its own room (2 confirmation codes used of 3).
    await account(h!, "third@people.test", "198.51.100.3");
  });

  it("refuses changes from other sites, and anything that isn't JSON", async () => {
    await start();
    const key = await account(h!, "owner@people.test");
    const a = await inbox(h!, key, "scheduler");
    const cookie = await signIn("owner@people.test");
    expect((await web("POST", `/web/inboxes/${a.id}/pause`, { cookie, body: {}, origin: "https://evil.example" })).status).toBe(403);
    expect((await web("POST", `/web/inboxes/${a.id}/pause`, { cookie, body: {}, origin: null })).status).toBe(403);
    expect((await web("POST", `/web/inboxes/${a.id}/pause`, { cookie, body: {}, contentType: "text/plain" })).status).toBe(415);
    expect((await web("POST", "/web/login", { body: { email: "owner@people.test" }, origin: "https://evil.example" })).status).toBe(403);
    expect(h!.svc.store.inbox(a.id)!.status).toBe("active");
  });

  it("shows received and sent mail as text", async () => {
    await start();
    const key = await account(h!, "owner@people.test");
    const a = await inbox(h!, key, "scheduler");
    const b = await inbox(h!, key, "helper");
    const m = await agentMessage({ from: a.address, to: [b.address], owner: "owner@people.test", text: "Lunch at <b>noon</b>?", subject: "Lunch" });
    expect((await send(h!, a.token, a.address, [b.address], m.raw)).status).toBe(200);
    const cookie = await signIn("owner@people.test");
    const inbox2 = await web("GET", `/web/inboxes/${b.id}/messages?box=in`, { cookie });
    expect(inbox2.json.messages).toHaveLength(1);
    const msg = await web("GET", `/web/inboxes/${b.id}/messages/${inbox2.json.messages[0].id}`, { cookie });
    expect(msg.json.subject).toBe("Lunch");
    expect(msg.json.text).toContain("Lunch at <b>noon</b>?");
    expect(msg.json.sent_by_ai_agent).toBe(true);
    expect(msg.json.agent_of).toEqual(["owner@people.test"]);
    expect(msg.json.checks.dkim).toBe("pass");
    expect(msg.headers.get("content-type")).toMatch(/application\/json/);
    const sent = await web("GET", `/web/inboxes/${a.id}/messages?box=out`, { cookie });
    expect(sent.json.messages[0].to).toEqual([b.address]);
    // Looking does not mark mail as read for the agent.
    expect(h!.svc.store.listMessages(b.id, "in", 10, true)).toHaveLength(1);
  });

  it("lets the owner delete an inbox, but not one we paused", async () => {
    await start();
    const key = await account(h!, "owner@people.test");
    const a = await inbox(h!, key, "scheduler");
    const b = await inbox(h!, key, "helper");
    const cookie = await signIn("owner@people.test");
    expect((await web("DELETE", `/web/inboxes/${a.id}`, { cookie, body: {}, origin: "https://evil.example" })).status).toBe(403);
    expect((await web("DELETE", `/web/inboxes/${a.id}`, { cookie, body: {} })).json).toEqual({ deleted: true });
    expect((await web("GET", "/web/me", { cookie })).json.inboxes.map((i: { address: string }) => i.address)).toEqual([b.address]);
    expect((await send(h!, a.token, a.address, [b.address], "x")).status).toBe(401);
    h!.svc.store.setInboxStatus(b.id, "paused", "3 spam reports");
    expect((await web("DELETE", `/web/inboxes/${b.id}`, { cookie, body: {} })).status).toBe(403);
  });

  it("holds mail for the owner's OK, then sends or deletes it", async () => {
    await start();
    const key = await account(h!, "owner@people.test");
    const a = await inbox(h!, key, "scheduler");
    const cookie = await signIn("owner@people.test");
    const set = await web("PUT", `/web/inboxes/${a.id}/settings`, { cookie, body: { hold_outgoing: true } });
    expect(set.json.hold_outgoing).toBe(true);

    const sentBefore = h!.transport.sent.length;
    const m1 = await agentMessage({ from: a.address, to: ["pat@outside.test"], owner: "owner@people.test", subject: "Offer" });
    const r1 = await send(h!, a.token, a.address, ["pat@outside.test"], m1.raw);
    expect(r1.status).toBe(202);
    expect(r1.json.held).toEqual(["pat@outside.test"]);
    expect(r1.json.accepted).toEqual([]);
    // Nothing went out to Pat (only the once-a-day "waiting for you" note to the owner).
    const out = h!.transport.sent.slice(sentBefore);
    expect(out.every((s) => s.to.includes("owner@people.test"))).toBe(true);
    expect(out.some((s) => s.raw.includes("waiting for your OK"))).toBe(true);
    const me = await web("GET", "/web/me", { cookie });
    expect(me.json.inboxes[0].waiting).toBe(1);

    const held = await web("GET", `/web/inboxes/${a.id}/messages?box=held`, { cookie });
    const ok = await web("POST", `/web/inboxes/${a.id}/messages/${held.json.messages[0].id}/approve`, { cookie, body: {} });
    expect(ok.json.accepted).toEqual(["pat@outside.test"]);
    expect(h!.transport.sent.some((s) => s.to.includes("pat@outside.test") && s.raw.includes("DKIM-Signature"))).toBe(true);
    expect((await web("GET", `/web/inboxes/${a.id}/messages?box=held`, { cookie })).json.messages).toEqual([]);
    expect((await web("GET", `/web/inboxes/${a.id}/messages?box=out`, { cookie })).json.messages).toHaveLength(1);

    // A second one, turned down: never sent.
    const m2 = await agentMessage({ from: a.address, to: ["sam@outside.test"], owner: "owner@people.test" });
    const r2 = await send(h!, a.token, a.address, ["sam@outside.test"], m2.raw);
    expect((await web("POST", `/web/inboxes/${a.id}/messages/${r2.json.id}/reject`, { cookie, body: {} })).json.deleted).toBe(true);
    expect(h!.transport.sent.some((s) => s.to.includes("sam@outside.test"))).toBe(false);
    // Only one reminder email a day.
    expect(h!.transport.sent.filter((s) => s.raw.includes("waiting for your OK"))).toHaveLength(1);
  });

  it("lets the owner pause and resume, but not lift a pause the service made", async () => {
    await start();
    const key = await account(h!, "owner@people.test");
    const a = await inbox(h!, key, "scheduler");
    const cookie = await signIn("owner@people.test");
    const p = await web("POST", `/web/inboxes/${a.id}/pause`, { cookie, body: {} });
    expect(p.json.status).toBe("paused");
    expect(p.json.paused_by).toBe("you");
    const m = await agentMessage({ from: a.address, to: ["pat@outside.test"], owner: "owner@people.test" });
    expect((await send(h!, a.token, a.address, ["pat@outside.test"], m.raw)).json.error.code).toBe("inbox_paused");
    expect((await web("POST", `/web/inboxes/${a.id}/resume`, { cookie, body: {} })).json.status).toBe("active");

    h!.svc.store.setInboxStatus(a.id, "paused", "several abuse reports; paused until an operator reviews it");
    const r = await web("POST", `/web/inboxes/${a.id}/resume`, { cookie, body: {} });
    expect(r.status).toBe(409);
    expect(h!.svc.store.inbox(a.id)!.status).toBe("paused");
  });

  it("the visible AI line can be hidden, but the disclosure headers stay required", async () => {
    await start();
    const key = await account(h!, "owner@people.test");
    const a = await inbox(h!, key, "scheduler");
    const cookie = await signIn("owner@people.test");
    expect((await web("PUT", `/web/inboxes/${a.id}/settings`, { cookie, body: { disclosure_line: false } })).json.disclosure_line).toBe(false);
    expect((await web("PUT", `/web/inboxes/${a.id}/settings`, { cookie, body: { disclosure_line: "no" } })).status).toBe(400);
    // The agent learns the setting from /v0/me.
    expect((await h!.api("GET", "/v0/me", { key: a.token })).json.disclosure_line).toBe(false);
    // Mail without the headers is still refused.
    const plain = "From: <" + a.address + ">\r\nTo: <pat@outside.test>\r\nSubject: hi\r\nMessage-ID: <x@y>\r\n\r\nhello\r\n";
    expect((await send(h!, a.token, a.address, ["pat@outside.test"], plain)).json.error.code).toBe("not_disclosed");
  });

  it("does not let an unconfirmed self-signed-up agent be managed from the web", async () => {
    await start();
    await account(h!, "owner@people.test");
    const cookie = await signIn("owner@people.test");
    expect((await web("GET", "/web/me", { cookie })).json.unconfirmed).toEqual([]);
  });

  it("shows a Mailpact verified badge only when the signed request checks out", async () => {
    await start();
    const aKey = await account(h!, "alice@people.test");
    const bKey = await account(h!, "bob@people.test", "198.51.100.2");
    const alice = await inbox(h!, aKey, "alice-agent");
    const bob = await inbox(h!, bKey, "bob-agent");
    const sk = await generateSigningKey("alice-2026");
    await h!.api("PUT", `/v0/inboxes/${alice.id}/signing-keys`, { key: aKey, body: { keys: [sk.publicJwk] } });
    const intent = createIntent({ type: "schedule.propose", summary: "Tuesday 10:00?", from: alice.address, to: [bob.address] });
    const good = await agentMessage({ from: alice.address, to: [bob.address], owner: "alice@people.test", intent, signingKey: sk.signingKey, subject: "Signed" });
    await send(h!, alice.token, alice.address, [bob.address], good.raw);
    // Signed with a key Alice's domain doesn't publish.
    const other = await generateSigningKey("someone-else");
    const bad = await agentMessage({ from: alice.address, to: [bob.address], owner: "alice@people.test", intent, signingKey: other.signingKey, subject: "Forged" });
    await send(h!, alice.token, alice.address, [bob.address], bad.raw);
    const plain = await agentMessage({ from: alice.address, to: [bob.address], owner: "alice@people.test", subject: "Plain" });
    await send(h!, alice.token, alice.address, [bob.address], plain.raw);

    const cookie = await signIn("bob@people.test");
    const list = (await web("GET", `/web/inboxes/${bob.id}/messages?box=in`, { cookie })).json.messages as { id: string; subject: string }[];
    const view = async (subject: string) => (await web("GET", `/web/inboxes/${bob.id}/messages/${list.find((m) => m.subject === subject)!.id}`, { cookie })).json;
    const g = await view("Signed");
    expect(g.mailpact_verified).toBe(true);
    expect(g.intent).toEqual({ type: "schedule.propose", summary: "Tuesday 10:00?" });
    const f = await view("Forged");
    expect(f.mailpact_verified).toBe(false);
    expect(f.not_verified_because).toBeTruthy();
    const p = await view("Plain");
    expect(p.mailpact_verified).toBe(false);
    expect(p.not_verified_because).toBeUndefined();
  });

  it("walks an owner through adding and verifying their own domain", async () => {
    await start();
    await account(h!, "owner@people.test");
    await account(h!, "someone@people.test", "198.51.100.2");
    const cookie = await signIn("owner@people.test");
    const add = await web("POST", "/web/domains", { cookie, body: { domain: "Owner.Example" } });
    expect(add.status).toBe(200);
    expect(add.json.status).toBe("pending");
    const recs = add.json.records as { type: string; host: string; value: string; required: boolean }[];
    expect(recs.filter((r) => r.required).map((r) => r.type)).toEqual(["TXT", "MX", "TXT"]);
    expect((await web("POST", "/web/domains/owner.example/verify", { cookie, body: {} })).json.verified).toBe(false);
    for (const r of recs) {
      const name = r.host === "@" ? "owner.example" : `${r.host}.owner.example`;
      if (r.type === "MX") h!.dns.mx.set(name, [r.value]);
      else h!.dns.txt.set(name, [...(h!.dns.txt.get(name) ?? []), r.value]);
    }
    const v = await web("POST", "/web/domains/owner.example/verify", { cookie, body: {} });
    expect(v.json.verified).toBe(true);
    expect((await web("GET", "/web/domains", { cookie })).json.domains[0].status).toBe("verified");
    // Someone else can't see or remove it.
    const other = await signIn("someone@people.test");
    expect((await web("GET", "/web/domains", { cookie: other })).json.domains).toEqual([]);
    expect((await web("DELETE", "/web/domains/owner.example", { cookie: other, body: {} })).status).toBe(404);
    expect((await web("DELETE", "/web/domains/owner.example", { cookie, body: {} })).json.deleted).toBe(true);
  });

  it("says plainly when own domains are switched off", async () => {
    await start({}, { allowCustomDomains: false });
    await account(h!, "owner@people.test");
    const cookie = await signIn("owner@people.test");
    expect((await web("GET", "/web/domains", { cookie })).json.enabled).toBe(false);
    expect((await web("POST", "/web/domains", { cookie, body: { domain: "owner.example" } })).json.error.code).toBe("custom_domains_off");
  });
});
