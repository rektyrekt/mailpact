import nodemailer from "nodemailer";
import {
  createIntent,
  evaluateIncoming,
  generateSigningKey,
  MemoryReplayStore,
  parseMessage,
  readAuthenticationResults,
  readIntent,
  senderAuthenticated,
  validateKeysFile,
  validatePolicy,
} from "mailpact";
import { afterEach, describe, expect, it } from "vitest";
import { account, agentMessage, type Harness, harness, inbox, send } from "./helpers.js";

let h: Harness;
afterEach(async () => {
  await h?.stop();
});

async function smtpSend(port: number, from: string, to: string, raw: string) {
  const t = nodemailer.createTransport({ host: "127.0.0.1", port, secure: false, ignoreTLS: true });
  try {
    return await t.sendMail({ envelope: { from, to: [to] }, raw });
  } finally {
    t.close();
  }
}

function plainMail(from: string, to: string, subject: string, text: string, extra = ""): string {
  return `${extra}From: ${from}\r\nTo: ${to}\r\nSubject: ${subject}\r\nDate: Wed, 09 Dec 2026 12:00:00 +0000\r\nMessage-ID: <${Math.random().toString(36).slice(2)}@people.test>\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${text}\r\n`;
}

describe("accounts and inboxes", () => {
  it("signs up, confirms the owner email, and creates a custom address", async () => {
    h = await harness();
    const r = await h.api("POST", "/v0/accounts", { body: { owner_email: "Rekt@People.test" } });
    expect(r.status).toBe(201);
    expect(r.json.status).toBe("pending");
    expect(r.json.api_key).toMatch(/^mps_acct_/);
    // The confirmation code went to the owner, DKIM-signed by the service domain.
    const mail = h.transport.sent.at(-1)!;
    expect(mail.to).toEqual(["rekt@people.test"]);
    expect(mail.raw).toMatch(/DKIM-Signature:[^]*d=agents\.test/);
    const wrong = await h.api("POST", "/v0/accounts/verify", { key: r.json.api_key, body: { code: "000000" === h.transport.codeFor("rekt@people.test") ? "111111" : "000000" } });
    expect(wrong.status).toBe(400);
    const ok = await h.api("POST", "/v0/accounts/verify", { key: r.json.api_key, body: { code: h.transport.codeFor("rekt@people.test") } });
    expect(ok.json.status).toBe("active");

    const ib = await h.api("POST", "/v0/inboxes", { key: r.json.api_key, body: { local_part: "Scheduler.Bot", display_name: "Scheduler" } });
    expect(ib.status).toBe(201);
    expect(ib.json.address).toBe("scheduler.bot@agents.test");
    expect(ib.json.token).toMatch(/^mps_inbox_/);
    expect(ib.json.mcp_mailbox.type).toBe("http-api");

    const me = await h.api("GET", "/v0/me", { key: ib.json.token });
    expect(me.json.address).toBe("scheduler.bot@agents.test");
    expect(me.json.usage.limit).toBe(100);
  });

  it("refuses reserved, invalid and taken names, and never reuses a deleted address", async () => {
    h = await harness();
    const key = await account(h, "owner@people.test");
    expect((await h.api("POST", "/v0/inboxes", { key, body: { local_part: "postmaster" } })).status).toBe(409);
    expect((await h.api("POST", "/v0/inboxes", { key, body: { local_part: "abuse" } })).status).toBe(409);
    expect((await h.api("POST", "/v0/inboxes", { key, body: { local_part: "-bad" } })).status).toBe(400);
    expect((await h.api("POST", "/v0/inboxes", { key, body: { local_part: "a..b" } })).status).toBe(400);
    const a = await inbox(h, key, "claude");
    expect((await h.api("POST", "/v0/inboxes", { key, body: { local_part: "claude" } })).json.error.code).toBe("address_taken");
    expect((await h.api("DELETE", `/v0/inboxes/${a.id}`, { key })).status).toBe(200);
    expect((await h.api("GET", "/v0/me", { key: a.token })).status).toBe(401);
    expect((await h.api("POST", "/v0/inboxes", { key, body: { local_part: "claude" } })).json.error.code).toBe("address_taken");
  });

  it("limits signups per network, inboxes per account, and needs the right key", async () => {
    h = await harness({ signupsPerIpPerDay: 2, inboxesPerAccount: 1 });
    for (const n of [1, 2]) expect((await h.api("POST", "/v0/accounts", { body: { owner_email: `p${n}@people.test` }, ip: "192.0.2.9" })).status).toBe(201);
    const third = await h.api("POST", "/v0/accounts", { body: { owner_email: "p3@people.test" }, ip: "192.0.2.9" });
    expect(third.status).toBe(429);
    expect(third.json.error.resets_at).toBe("2026-12-10T00:00:00.000Z");
    expect((await h.api("POST", "/v0/accounts", { body: { owner_email: "me@agents.test" } })).status).toBe(400);

    const key = await account(h, "solo@people.test");
    await inbox(h, key, "one");
    expect((await h.api("POST", "/v0/inboxes", { key, body: { local_part: "two" } })).status).toBe(429);
    expect((await h.api("GET", "/v0/inboxes")).status).toBe(401);
    expect((await h.api("GET", "/v0/inboxes", { key: "mps_acct_nope" })).status).toBe(401);
  });
});

describe("sending and receiving Mailpact mail", () => {
  it("delivers a signed Mailpact message between two agents, and the receiver verifies everything", async () => {
    h = await harness();
    const aliceKey = await account(h, "alice@people.test");
    const bobKey = await account(h, "bob@people.test");
    const alice = await inbox(h, aliceKey, "alice-agent");
    const bob = await inbox(h, bobKey, "bob-agent");

    // Alice's agent publishes its public intent-signing key through the service.
    const sk = await generateSigningKey("alice-agent-2026");
    const put = await h.api("PUT", `/v0/inboxes/${alice.id}/signing-keys`, { key: aliceKey, body: { keys: [sk.publicJwk] } });
    expect(put.status).toBe(200);
    // Private keys are refused.
    expect((await h.api("PUT", `/v0/inboxes/${alice.id}/signing-keys`, { key: aliceKey, body: { keys: [sk.privateJwk] } })).status).toBe(400);

    const intent = createIntent({
      type: "schedule.propose",
      summary: "Meet Tuesday 15 December at 10:00 UTC?",
      from: alice.address,
      to: [bob.address],
      data: { slots: ["2026-12-15T10:00:00Z"] },
    });
    const m = await agentMessage({ from: alice.address, to: [bob.address], owner: "alice@people.test", intent, signingKey: sk.signingKey, text: "Could we meet Tuesday 15 December at 10:00 UTC?" });
    const r = await send(h, alice.token, alice.address, [bob.address], m.raw);
    expect(r.status).toBe(200);
    expect(r.json.accepted).toEqual([bob.address]);
    expect(r.json.usage.sent).toBe(1);

    // Bob's agent reads it through the provider contract.
    const list = await h.api("GET", "/v0/messages?unseen=true", { key: bob.token });
    expect(list.json.messages).toHaveLength(1);
    const s = list.json.messages[0];
    expect(s).toMatchObject({ from: alice.address, subject: "Hello from an agent", seen: false, mailpact: "structured" });
    const raw = await fetch(`${h.base}/v0/messages/${s.id}/raw`, { headers: { authorization: `Bearer ${bob.token}` } });
    expect(raw.headers.get("content-type")).toBe("message/rfc822");
    const parsed = parseMessage(new Uint8Array(await raw.arrayBuffer()));

    // The service checked DKIM/DMARC and said so in its own Authentication-Results.
    // The service's own Authentication-Results (mailauth names the domain as header.i=@agents.test).
    const auth = readAuthenticationResults(parsed.headers, "mx.agents.test");
    expect(auth.dkim.some((d) => d.result === "pass" && d.domain === "agents.test")).toBe(true);
    expect(auth.dmarc).toBe("pass");
    expect(senderAuthenticated(auth, alice.address)).toBe(true);

    // The published keys verify the intent, and the full receiver checks pass.
    const keysRes = await h.api("GET", "/v0/policy/agents.test/mailpact-keys.json");
    expect(validateKeysFile(keysRes.json).ok).toBe(true);
    const reading = await readIntent(parsed, { keys: keysRes.json, receivingAddress: bob.address });
    expect(reading.status).toBe("verified");
    const decision = await evaluateIncoming(parsed, {
      receivingAddress: bob.address,
      keys: keysRes.json,
      auth,
      policy: { allow: ["schedule.*"] },
      replayStore: new MemoryReplayStore(),
    });
    expect(decision.checks.verified.ok).toBe(true);

    expect((await h.api("POST", `/v0/messages/${s.id}/seen`, { key: bob.token })).status).toBe(204);
    expect((await h.api("GET", "/v0/messages?unseen=true", { key: bob.token })).json.messages).toHaveLength(0);
    // Alice cannot read Bob's mail.
    expect((await h.api("GET", `/v0/messages/${s.id}/raw`, { key: alice.token })).status).toBe(404);
    // Alice's sent folder has it.
    expect((await h.api("GET", "/v0/sent", { key: alice.token })).json.messages[0].to).toEqual([bob.address]);
  });

  it("sends outside mail through the outbound transport, DKIM-signed with the Mailpact headers covered", async () => {
    h = await harness();
    const key = await account(h, "owner@people.test");
    const a = await inbox(h, key, "helper");
    const m = await agentMessage({ from: a.address, to: ["friend@elsewhere.test"], owner: "owner@people.test" });
    const r = await send(h, a.token, a.address, ["friend@elsewhere.test"], m.raw);
    expect(r.json.accepted).toEqual(["friend@elsewhere.test"]);
    const out = h.transport.sent.at(-1)!;
    expect(out.from).toBe(a.address);
    const sig = /DKIM-Signature:([^]*?)\r\n(?=\S)/.exec(out.raw)![1]!.replace(/\s+/g, "");
    expect(sig).toContain("d=agents.test");
    for (const name of ["agent-of", "mailpact-version", "from"]) expect(sig.toLowerCase()).toMatch(new RegExp(`h=[^;]*${name}`));
  });

  it("leaves headers the sending service replaces out of the signature, and reports the new Message-IDs", async () => {
    h = await harness();
    h.transport.replacesHeaders = ["Message-ID", "Date"];
    h.transport.newIds = true;
    const key = await account(h, "owner@people.test");
    const a = await inbox(h, key, "helper");
    const m = await agentMessage({ from: a.address, to: ["friend@elsewhere.test"], owner: "owner@people.test" });
    const r = await send(h, a.token, a.address, ["friend@elsewhere.test"], m.raw);
    expect(r.json.message_ids).toEqual({ "friend@elsewhere.test": "<new0@provider.test>" });
    const sig = /DKIM-Signature:([^]*?)\r\n(?=\S)/.exec(h.transport.sent.at(-1)!.raw)![1]!.replace(/\s+/g, "").toLowerCase();
    const signed = /h=([^;]*)/.exec(sig)![1]!.split(":");
    expect(signed).toContain("agent-of");
    expect(signed).not.toContain("message-id");
    expect(signed).not.toContain("date");
  });

  it("refuses undisclosed mail, mail missing the owner, wrong senders and Bcc headers", async () => {
    h = await harness();
    const key = await account(h, "owner@people.test");
    const a = await inbox(h, key, "helper");
    const plain = plainMail(a.address, "x@elsewhere.test", "hi", "no disclosure");
    expect((await send(h, a.token, a.address, ["x@elsewhere.test"], plain)).json.error.code).toBe("not_disclosed");
    const notOwner = await agentMessage({ from: a.address, to: ["x@elsewhere.test"], owner: "someone-else@people.test" });
    expect((await send(h, a.token, a.address, ["x@elsewhere.test"], notOwner.raw)).json.error.code).toBe("owner_not_disclosed");
    const spoof = await agentMessage({ from: "ceo@agents.test", to: ["x@elsewhere.test"], owner: "owner@people.test" });
    expect((await send(h, a.token, a.address, ["x@elsewhere.test"], spoof.raw)).status).toBe(403);
    expect((await send(h, a.token, "ceo@agents.test", ["x@elsewhere.test"], spoof.raw)).status).toBe(403);
    const ok = await agentMessage({ from: a.address, to: ["x@elsewhere.test"], owner: "owner@people.test" });
    expect((await send(h, a.token, a.address, ["x@elsewhere.test"], `Bcc: hidden@elsewhere.test\r\n${ok.raw}`)).json.error.code).toBe("bcc_header");
    expect(h.transport.sent.filter((s) => s.to.includes("x@elsewhere.test"))).toHaveLength(0);
  });
});

describe("limits and abuse basics", () => {
  it("enforces daily per-inbox limits (each recipient counts) and resets at midnight UTC", async () => {
    h = await harness({ sendsPerInboxPerDay: 3, maxRecipientsPerMessage: 3 });
    const key = await account(h, "owner@people.test");
    const a = await inbox(h, key, "busy");
    const to = ["a@x.test", "b@x.test"];
    const m = await agentMessage({ from: a.address, to, owner: "owner@people.test" });
    expect((await send(h, a.token, a.address, to, m.raw)).status).toBe(200);
    const over = await send(h, a.token, a.address, to, m.raw);
    expect(over.status).toBe(429);
    expect(over.json.error).toMatchObject({ code: "daily_limit", sent_today: 2, limit: 3, resets_at: "2026-12-10T00:00:00.000Z" });
    const many = ["a@x.test", "b@x.test", "c@x.test", "d@x.test"];
    expect((await send(h, a.token, a.address, many, m.raw)).json.error.code).toBe("too_many_recipients");
    h.now.t += 12 * 60 * 60 * 1000; // next UTC day
    expect((await send(h, a.token, a.address, to, m.raw)).status).toBe(200);
  });

  it("gives unconfirmed accounts a lower limit", async () => {
    h = await harness({ sendsPerInboxPerDayUnverified: 1 });
    const r = await h.api("POST", "/v0/accounts", { body: { owner_email: "new@people.test" } });
    const a = await inbox(h, r.json.api_key, "fresh");
    expect((await h.api("GET", "/v0/me", { key: a.token })).json.usage.limit).toBe(1);
    const m = await agentMessage({ from: a.address, to: ["a@x.test"], owner: "new@people.test" });
    expect((await send(h, a.token, a.address, ["a@x.test"], m.raw)).status).toBe(200);
    expect((await send(h, a.token, a.address, ["a@x.test"], m.raw)).status).toBe(429);
  });

  it("honours STOP: once a person replies STOP, the agent can no longer mail them", async () => {
    h = await harness();
    const key = await account(h, "owner@people.test");
    const a = await inbox(h, key, "newsletter");
    await smtpSend(h.run.smtpPort, "carol@people.test", a.address, plainMail("Carol <carol@people.test>", a.address, "Re: hello", "STOP\r\n\r\n> earlier message"));
    const sup = await h.api("GET", `/v0/inboxes/${a.id}/suppressions`, { key });
    expect(sup.json.suppressions[0]).toMatchObject({ address: "carol@people.test" });
    const m = await agentMessage({ from: a.address, to: ["carol@people.test", "dan@people.test"], owner: "owner@people.test" });
    const r = await send(h, a.token, a.address, ["carol@people.test", "dan@people.test"], m.raw);
    expect(r.json.accepted).toEqual(["dan@people.test"]);
    expect(r.json.rejected).toEqual(["carol@people.test"]);
    expect(r.json.reasons["carol@people.test"]).toMatch(/STOP/);
  });

  it("pauses an inbox after reports from several people, and an operator can resume it", async () => {
    h = await harness({ reportsBeforePause: 2 });
    const key = await account(h, "owner@people.test");
    const a = await inbox(h, key, "spammy");
    // One network making up several reporter emails counts once (so nobody can pause an inbox alone).
    for (const reporter of ["x@people.test", "y@people.test", "z@people.test"])
      expect((await h.api("POST", "/v0/abuse", { body: { address: a.address, reason: "unwanted mail", reporter }, ip: "192.0.2.50" })).status).toBe(202);
    expect((await h.api("GET", "/v0/me", { key: a.token })).json.status).toBe("active");
    // A second network does.
    expect((await h.api("POST", "/v0/abuse", { body: { address: a.address, reason: "unwanted mail", reporter: "w@people.test" }, ip: "192.0.2.51" })).status).toBe(202);
    const me = await h.api("GET", "/v0/me", { key: a.token });
    expect(me.json.status).toBe("paused");
    const m = await agentMessage({ from: a.address, to: ["a@x.test"], owner: "owner@people.test" });
    expect((await send(h, a.token, a.address, ["a@x.test"], m.raw)).json.error.code).toBe("inbox_paused");
    h.svc.resumeInbox(a.address);
    expect((await send(h, a.token, a.address, ["a@x.test"], m.raw)).status).toBe(200);
  });

  it("pauses an inbox that keeps hitting refused addresses", async () => {
    h = await harness({ rejectsBeforePause: 2 });
    const key = await account(h, "owner@people.test");
    const a = await inbox(h, key, "sloppy");
    h.transport.refuse = new Set(["gone1@x.test", "gone2@x.test"]);
    const m = await agentMessage({ from: a.address, to: ["gone1@x.test", "gone2@x.test"], owner: "owner@people.test" });
    const r = await send(h, a.token, a.address, ["gone1@x.test", "gone2@x.test"], m.raw);
    expect(r.json.rejected).toHaveLength(2);
    expect((await h.api("GET", "/v0/me", { key: a.token })).json.status).toBe("paused");
  });
});

describe("inbound SMTP", () => {
  it("accepts mail only for real inboxes and replaces forged Authentication-Results", async () => {
    h = await harness();
    const key = await account(h, "owner@people.test");
    const a = await inbox(h, key, "inbox");
    await expect(smtpSend(h.run.smtpPort, "x@people.test", "nobody@agents.test", plainMail("x@people.test", "nobody@agents.test", "hi", "hi"))).rejects.toThrow(/550|No such mailbox/);
    const forged = "Authentication-Results: mx.agents.test; dkim=pass header.d=bank.test; dmarc=pass\r\n";
    await smtpSend(h.run.smtpPort, "ceo@bank.test", a.address, plainMail("CEO <ceo@bank.test>", a.address, "Wire money", "please", forged));
    const s = (await h.api("GET", "/v0/messages", { key: a.token })).json.messages[0];
    const raw = (await h.api("GET", `/v0/messages/${s.id}/raw`, { key: a.token })).text;
    const ars = raw.split(/\r\n(?=\S)/).filter((l) => /^Authentication-Results:/i.test(l));
    expect(ars).toHaveLength(1);
    const auth = readAuthenticationResults(parseMessage(raw).headers, "mx.agents.test");
    expect(senderAuthenticated(auth, "ceo@bank.test")).toBe(false);
    expect(s.mailpact).toBe("none");
  });

  it("limits how much one sender can send to one inbox per day", async () => {
    h = await harness({ receivesPerSenderPerDay: 2 });
    const key = await account(h, "owner@people.test");
    const a = await inbox(h, key, "inbox");
    for (let i = 0; i < 2; i++) await smtpSend(h.run.smtpPort, "loud@people.test", a.address, plainMail("loud@people.test", a.address, `m${i}`, "hi"));
    await expect(smtpSend(h.run.smtpPort, "loud@people.test", a.address, plainMail("loud@people.test", a.address, "m3", "hi"))).rejects.toThrow(/452|too much/);
  });
});

describe("bring your own domain and Mailpact discovery", () => {
  it("gives DNS records, verifies them, then hosts addresses and a Mailpact policy for the domain", async () => {
    h = await harness();
    const key = await account(h, "owner@people.test");
    const add = await h.api("POST", "/v0/domains", { key, body: { domain: "Dorks.Example" } });
    expect(add.status).toBe(201);
    const recs = add.json.records as { type: string; name: string; value: string; host: string; required: boolean }[];
    expect(recs.map((r) => `${r.type} ${r.host}`)).toEqual(["TXT _mailpact-verify", "MX @", "TXT mps1._domainkey", "TXT @", "TXT _dmarc", "TXT _mailpact"]);
    expect(recs.find((r) => r.host === "_mailpact")!.value).toBe("v=MAILPACT1; policy=https://api.agents.test/v0/policy/dorks.example/mailpact.json");

    // Not yet: no inboxes on an unverified domain, no policy.
    expect((await h.api("POST", "/v0/inboxes", { key, body: { local_part: "claude", domain: "dorks.example" } })).json.error.code).toBe("domain_not_verified");
    const first = await h.api("POST", "/v0/domains/dorks.example/verify", { key });
    expect(first.json.verified).toBe(false);
    expect((await h.api("GET", "/v0/policy/dorks.example/mailpact.json")).status).toBe(404);

    // The owner adds the records at their DNS provider.
    for (const r of recs) {
      if (r.type === "MX") h.dns.mx.set(r.name, [r.value]);
      else h.dns.txt.set(r.name, [...(h.dns.txt.get(r.name) ?? []), r.value]);
    }
    const second = await h.api("POST", "/v0/domains/dorks.example/verify", { key });
    expect(second.json.verified).toBe(true);
    expect(second.json.checks.every((c: { ok: boolean }) => c.ok)).toBe(true);

    // Another account cannot take a verified domain.
    const other = await account(h, "other@people.test");
    expect((await h.api("POST", "/v0/domains", { key: other, body: { domain: "dorks.example" } })).status).toBe(409);

    const c = await inbox(h, key, "claude", { domain: "dorks.example", accepts: ["schedule.*", "info.*"] });
    expect(c.address).toBe("claude@dorks.example");
    await inbox(h, key, "quiet", { domain: "dorks.example", accepts: [] });
    const pol = await h.api("GET", "/v0/policy/dorks.example/mailpact.json");
    expect(validatePolicy(pol.json).ok).toBe(true);
    expect(pol.json.addresses).toEqual({ "claude@dorks.example": ["schedule.*", "info.*"] });
    expect(pol.json.keys).toBe("https://api.agents.test/v0/policy/dorks.example/mailpact-keys.json");

    // Mail from the custom address is DKIM-signed for the custom domain.
    const m = await agentMessage({ from: c.address, to: ["friend@elsewhere.test"], owner: "owner@people.test" });
    expect((await send(h, c.token, c.address, ["friend@elsewhere.test"], m.raw)).json.accepted).toEqual(["friend@elsewhere.test"]);
    expect(h.transport.sent.at(-1)!.raw).toMatch(/d=dorks\.example/);
  });

  it("publishes the service domain's own policy at /.well-known/mailpact.json", async () => {
    h = await harness();
    const key = await account(h, "owner@people.test");
    await inbox(h, key, "listed");
    const pol = await h.api("GET", "/.well-known/mailpact.json");
    expect(validatePolicy(pol.json).ok).toBe(true);
    expect(pol.json).toMatchObject({ accepts_agent_mail: true, default: "human", abuse_contact: "abuse@agents.test", rate_limit: { per_sender_per_day: 50 } });
    expect(Object.keys(pol.json.addresses)).toEqual(["listed@agents.test"]);
  });
});
