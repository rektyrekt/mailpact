/**
 * The website's waitlist: stores only an email and a time, sends no mail,
 * answers the browser only from the site's own origin, and has daily caps.
 */
import { afterEach, describe, expect, it } from "vitest";
import { type Harness, harness } from "./helpers.js";

const ADMIN = "a".repeat(40);
const SITE = "https://carrierbots.example";
let h: Harness | undefined;
afterEach(async () => {
  await h?.stop();
  h = undefined;
});

const join = (email: unknown, ip = "198.51.100.1", origin = SITE) =>
  fetch(`${h!.base}/v0/waitlist`, { method: "POST", headers: { "content-type": "application/json", origin, "x-forwarded-for": ip }, body: JSON.stringify({ email }) });

describe("waitlist", () => {
  it("stores the email once, sends nothing, and lets the admin list and remove it", async () => {
    h = await harness({}, { signups: "invite", adminSecret: ADMIN, siteOrigins: [SITE] });
    const sent = h.transport.sent.length;
    const r = await join("Sam@People.test");
    expect(r.status).toBe(201);
    expect(r.headers.get("access-control-allow-origin")).toBe(SITE);
    expect((await join("sam@people.test")).status).toBe(201); // same answer for a repeat
    expect(h.transport.sent.length).toBe(sent);
    const list = await h.api("GET", "/v0/admin/waitlist", { key: ADMIN });
    expect(list.json.waitlist.map((w: { email: string }) => w.email)).toEqual(["sam@people.test"]);
    expect(Object.keys(list.json.waitlist[0]).sort()).toEqual(["email", "joined_at"]);
    expect((await h.api("GET", "/v0/admin/waitlist")).status).toBe(401);
    expect((await h.api("DELETE", "/v0/admin/waitlist/sam%40people.test", { key: ADMIN })).json.removed).toBe(true);
    expect((await h.api("GET", "/v0/admin/waitlist", { key: ADMIN })).json.waitlist).toEqual([]);
  });

  it("rejects bad or overlong emails and oversized bodies", async () => {
    h = await harness({}, { siteOrigins: [SITE] });
    expect((await join("not-an-email")).status).toBe(400);
    expect((await join(`${"x".repeat(250)}@people.test`)).status).toBe(400);
    const big = await fetch(`${h.base}/v0/waitlist`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "a@b.test", pad: "x".repeat(5000) }) });
    expect(big.status).toBe(413);
  });

  it("allows only the site's exact origin, without cookies", async () => {
    h = await harness({}, { siteOrigins: [SITE] });
    const pre = await fetch(`${h.base}/v0/waitlist`, { method: "OPTIONS", headers: { origin: SITE, "access-control-request-method": "POST" } });
    expect(pre.status).toBe(204);
    expect(pre.headers.get("access-control-allow-origin")).toBe(SITE);
    expect(pre.headers.get("access-control-allow-credentials")).toBeNull();
    const other = await join("x@people.test", "198.51.100.2", "https://evil.example");
    expect(other.headers.get("access-control-allow-origin")).toBeNull();
    const err = await join("nope");
    expect(err.headers.get("access-control-allow-origin")).toBe(SITE); // so the page can show the error
  });

  it("caps sign-ups per network and per day", async () => {
    h = await harness({ waitlistPerIpPerDay: 2, waitlistPerDay: 3 }, { siteOrigins: [SITE] });
    expect((await join("a@people.test", "2001:db8:1:2::1")).status).toBe(201);
    expect((await join("b@people.test", "2001:db8:1:2::2")).status).toBe(201);
    expect((await (await join("c@people.test", "2001:db8:1:2::3")).json()).error.code).toBe("waitlist_limit");
    expect((await join("d@people.test", "198.51.100.5")).status).toBe(201);
    expect((await (await join("e@people.test", "198.51.100.6")).json()).error.code).toBe("waitlist_full");
    h.now.t += 86_400_000;
    expect((await join("e@people.test", "198.51.100.6")).status).toBe(201);
  });
});

describe("waitlist at the Worker's front door", () => {
  it("a rate-limited answer still carries CORS for the site, so the page can say 'try later'", async () => {
    const { gate } = await import("../src/worker-gate.js");
    const env = { SIGNUP_LIMIT: { limit: async () => ({ success: false }) }, MPS_SITE_ORIGINS: `${SITE},https://www.carrierbots.example` };
    const req = (origin: string) => new Request("https://api.example.test/v0/waitlist", { method: "POST", headers: { origin, "cf-connecting-ip": "198.51.100.9" } });
    const ok = await gate(req(SITE), env);
    expect(ok?.status).toBe(429);
    expect(ok?.headers.get("access-control-allow-origin")).toBe(SITE);
    expect((await gate(req("https://evil.example"), env))?.headers.get("access-control-allow-origin")).toBeNull();
  });
});
