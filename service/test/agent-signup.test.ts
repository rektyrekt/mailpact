import { generateSigningKey } from "mailpact";
import { afterEach, describe, expect, it } from "vitest";
import { leadingZeroBits, solvePow } from "../src/service.js";
import { agentMessage, type Harness, harness, send } from "./helpers.js";

let h: Harness;
afterEach(async () => {
  await h?.stop();
});

async function selfSignup(h: Harness, body: Record<string, unknown>, ip = "198.51.100.20") {
  const ch = (await h.api("GET", "/v0/agent-signup/challenge")).json;
  const nonce = solvePow(ch.challenge, ch.difficulty);
  return h.api("POST", "/v0/agent-signup", { body: { ...body, challenge: ch.challenge, nonce }, ip });
}

function claimLink(h: Harness, owner: string): string {
  const m = [...h.transport.sent].reverse().find((s) => s.to.includes(owner) && s.raw.includes("/claim/"))!;
  return /https:\/\/api\.agents\.test(\/claim\/[A-Za-z0-9_-]+)/.exec(m.raw)![1]!;
}

async function form(h: Harness, path: string, body = "") {
  const r = await fetch(`${h.base}${path}`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body });
  return { status: r.status, text: await r.text() };
}

describe("agent self-signup", () => {
  it("gives the agent a limited inbox at once, and the owner unlocks it with the emailed link", async () => {
    h = await harness({ agentSignupPowBits: 8 });
    const sk = await generateSigningKey("helper-1");
    const r = await selfSignup(h, { owner_email: "Owner@People.test", local_part: "helper", signing_keys: [sk.publicJwk] });
    expect(r.status).toBe(201);
    expect(r.json).toMatchObject({ address: "helper@agents.test", owner_email: "owner@people.test", owner_confirmed: false, restrictions: { send_only_to: ["owner@people.test"], sends_per_day: 5, listed_in_policy: false } });
    expect(r.json.token).toMatch(/^mps_inbox_/);
    expect(r.json.api_key).toBeUndefined(); // the agent never gets the account key
    const token = r.json.token as string;
    const addr = "helper@agents.test";

    // Before the owner confirms: not listed, keys not published, can only write to the owner.
    expect((await h.api("GET", "/.well-known/mailpact.json")).json.addresses[addr]).toBeUndefined();
    expect((await h.api("GET", "/v0/policy/agents.test/mailpact-keys.json")).json.keys).toEqual([]);
    const toStranger = await agentMessage({ from: addr, to: ["stranger@x.test"], owner: "owner@people.test" });
    const refused = await send(h, token, addr, ["stranger@x.test"], toStranger.raw);
    expect(refused.status).toBe(403);
    expect(refused.json.error.code).toBe("awaiting_owner");
    const hello = await agentMessage({ from: addr, to: ["owner@people.test"], owner: "owner@people.test", text: "Hi, I'm your new agent." });
    expect((await send(h, token, addr, ["owner@people.test"], hello.raw)).json.usage).toMatchObject({ sent: 1, limit: 5 });

    // The owner opens the link: the page alone changes nothing.
    const link = claimLink(h, "owner@people.test");
    const page = await fetch(`${h.base}${link}`);
    expect(page.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(await page.text()).toContain("helper@agents.test");
    expect((await h.api("GET", "/v0/me", { key: token })).json.owner_confirmed).toBe(false);

    // Confirm: the owner gets the account key once, and the limits lift.
    const ok = await form(h, `${link}/confirm`);
    expect(ok.status).toBe(200);
    const apiKey = /(mps_acct_[A-Za-z0-9_-]+)/.exec(ok.text)![1]!;
    expect((await h.api("GET", "/v0/account", { key: apiKey })).json.status).toBe("active");
    expect((await h.api("GET", "/v0/me", { key: token })).json).toMatchObject({ owner_confirmed: true, usage: { limit: 100 } });
    expect((await send(h, token, addr, ["stranger@x.test"], toStranger.raw)).status).toBe(200);
    expect((await h.api("GET", "/.well-known/mailpact.json")).json.addresses[addr]).toEqual(["*"]);
    expect((await h.api("GET", "/v0/policy/agents.test/mailpact-keys.json")).json.keys[0].kid).toBe("helper-1");
    // The link works once.
    expect((await fetch(`${h.base}${link}`)).status).toBe(404);
  });

  it("lets the named person say 'this wasn't me' and block future signups naming them", async () => {
    h = await harness({ agentSignupPowBits: 8 });
    const r = await selfSignup(h, { owner_email: "victim@people.test", local_part: "impostor" });
    const rej = await form(h, `${claimLink(h, "victim@people.test")}/reject`, "block=1");
    expect(rej.status).toBe(200);
    expect((await h.api("GET", "/v0/me", { key: r.json.token })).status).toBe(401);
    const again = await selfSignup(h, { owner_email: "victim@people.test", local_part: "impostor2" });
    expect(again.status).toBe(403);
    expect(again.json.error.code).toBe("owner_opted_out");
  });

  it("stops an unconfirmed inbox after the deadline, but the owner can still confirm later", async () => {
    h = await harness({ agentSignupPowBits: 8, agentClaimHours: 72 });
    const r = await selfSignup(h, { owner_email: "slow@people.test", local_part: "patient" });
    h.now.t += 73 * 3600_000;
    const m = await agentMessage({ from: "patient@agents.test", to: ["slow@people.test"], owner: "slow@people.test" });
    expect((await send(h, r.json.token, "patient@agents.test", ["slow@people.test"], m.raw)).json.error.code).toBe("claim_expired");
    expect(h.svc.checkRecipient("patient@agents.test", "x@people.test")?.code).toBe(550);
    await form(h, `${claimLink(h, "slow@people.test")}/confirm`);
    expect((await send(h, r.json.token, "patient@agents.test", ["slow@people.test"], m.raw)).status).toBe(200);
  });

  it("requires a fresh, solved proof-of-work challenge", async () => {
    h = await harness({ agentSignupPowBits: 12 });
    const ch = (await h.api("GET", "/v0/agent-signup/challenge")).json;
    expect(ch).toMatchObject({ difficulty: 12, algorithm: "sha256" });
    const body = { owner_email: "o@people.test", local_part: "pow" };
    // Wrong answer (a nonce that does not solve it).
    let bad = "x";
    for (let i = 0; ; i++) {
      const { createHash } = await import("node:crypto");
      if (leadingZeroBits(createHash("sha256").update(`${ch.challenge}:n${i}`).digest()) < 12) {
        bad = `n${i}`;
        break;
      }
    }
    expect((await h.api("POST", "/v0/agent-signup", { body: { ...body, challenge: ch.challenge, nonce: bad } })).json.error.code).toBe("bad_proof_of_work");
    // A forged challenge.
    const forged = ch.challenge.replace(/\.12\./, ".1.");
    expect((await h.api("POST", "/v0/agent-signup", { body: { ...body, challenge: forged, nonce: solvePow(forged, 1) } })).json.error.message).toMatch(/not issued/);
    // Solved: works once, not twice.
    const nonce = solvePow(ch.challenge, 12);
    expect((await h.api("POST", "/v0/agent-signup", { body: { ...body, challenge: ch.challenge, nonce } })).status).toBe(201);
    expect((await h.api("POST", "/v0/agent-signup", { body: { ...body, local_part: "pow2", challenge: ch.challenge, nonce } })).json.error.message).toMatch(/already used/);
    // Expired.
    const ch2 = (await h.api("GET", "/v0/agent-signup/challenge")).json;
    h.now.t += 11 * 60_000;
    expect((await h.api("POST", "/v0/agent-signup", { body: { ...body, local_part: "pow3", challenge: ch2.challenge, nonce: solvePow(ch2.challenge, 12) } })).json.error.message).toMatch(/expired/);
  });

  it("limits signups per owner and per network, and a failed signup does not use up the name", async () => {
    h = await harness({ agentSignupPowBits: 4, agentSignupsPerOwnerPerDay: 2, signupsPerIpPerDay: 3 });
    expect((await selfSignup(h, { owner_email: "busy@people.test", local_part: "a1" })).status).toBe(201);
    expect((await selfSignup(h, { owner_email: "busy@people.test", local_part: "a2" })).status).toBe(201);
    expect((await selfSignup(h, { owner_email: "busy@people.test", local_part: "a3" })).json.error.code).toBe("owner_limit");
    expect((await selfSignup(h, { owner_email: "other@people.test", local_part: "b1" })).status).toBe(201);
    expect((await selfSignup(h, { owner_email: "third@people.test", local_part: "c1" })).json.error.code).toBe("signup_limit");
    // A bad key is refused, and the name stays free.
    const bad = await selfSignup(h, { owner_email: "k@people.test", local_part: "keyed", signing_keys: [{ kty: "oct", k: "x", kid: "bad" }] }, "192.0.2.50");
    expect(bad.status).toBe(400);
    expect((await selfSignup(h, { owner_email: "k@people.test", local_part: "keyed" }, "192.0.2.50")).status).toBe(201);
    expect((await selfSignup(h, { owner_email: "z@agents.test", local_part: "loop" }, "192.0.2.51")).json.error.code).toBe("invalid_email");
  });
});
