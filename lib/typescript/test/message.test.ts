import { describe, expect, it } from "vitest";
import {
  composeMessage,
  composeReply,
  createIntent,
  parseMessage,
  readIntent,
  verifyIntentSignature,
  checkDkimCoverage,
  dkimHeadersToSign,
  readAuthenticationResults,
  senderAuthenticated,
  decodeAgentAttribution,
  MAILPACT_CONTEXT,
  extractIntent,
  effectiveType,
  typeMatches,
  generateSigningKey,
  buildKeysFile,
  parseAddressList,
  formatAddress,
} from "../src/index.js";
import { publicKeys, signingKey } from "./helpers.js";

const propose = () =>
  createIntent({
    type: "schedule.propose",
    summary: "30-minute intro call next week",
    from: "scheduler@acme.example",
    to: ["scheduling@globex.example"],
    data: { duration_minutes: 30, slots: ["2026-12-15T15:00:00Z"] },
    replyTypes: ["schedule.accept", "schedule.decline"],
  });

const base = {
  from: { name: "Scheduling Agent", address: "scheduler@acme.example" },
  to: ["scheduling@globex.example"],
  subject: "Intro call",
  agentOf: [{ name: "Dana Ruiz", address: "dana@acme.example" }],
  autonomy: "autonomous" as const,
  text: "Dana would like a 30-minute intro call on Tue 15 Dec at 15:00 UTC.",
};

describe("compose and parse", () => {
  it("round-trips a signed structured message", async () => {
    const intent = propose();
    const sent = await composeMessage({ ...base, intent, signingKey: signingKey("acme.example") });
    expect(sent.raw).toMatch(/\r\n/);
    expect(sent.raw.split("\r\n").every((l) => l.length <= 78)).toBe(true);
    const m = parseMessage(sent.raw);
    expect(m.conformance).toBe("structured");
    expect(m.problems).toEqual([]);
    expect(m.disclosure.autoSubmitted).toBe("auto-generated");
    expect(m.text).toContain("Sent by an AI agent on behalf of Dana Ruiz (dana@acme.example)");
    const r = await readIntent(m, { keys: publicKeys("acme.example"), receivingAddress: "scheduling@globex.example" });
    expect(r.status).toBe("verified");
    expect(r.intent).toEqual(intent);
    expect(r.effectiveType).toBe("schedule.propose");
  });

  it("lists every disclosure header for DKIM", async () => {
    const sent = await composeMessage({ ...base, agentAttribution: { owner: "dana@acme.example" }, intent: propose(), signingKey: signingKey("acme.example") });
    for (const h of ["From", "Agent-of", "Agent-attribution", "Mailpact-Version", "Mailpact-Autonomy", "Mailpact-Signature"]) expect(sent.dkimHeaders).toContain(h);
    const m = parseMessage(sent.raw);
    expect(decodeAgentAttribution(m.headers.find((h) => h.name === "Agent-attribution")!.value)).toEqual({ owner: "dana@acme.example" });
    expect(m.disclosure.agentAttribution).toEqual({ owner: "dana@acme.example" });
    expect(dkimHeadersToSign(m.headers)).toEqual(sent.dkimHeaders);
  });

  it("encodes non-ASCII subjects, names and bodies", async () => {
    const sent = await composeMessage({
      ...base,
      from: { name: "Agent Zoë", address: "scheduler@acme.example" },
      agentOf: [{ name: "José Müller, CEO", address: "jose@acme.example" }],
      subject: "Café meeting ☕ about the très long subject line that needs several encoded words",
      text: "Prix: 12 € — merci.\nA line with trailing space \nend",
      html: "<p>Prix: 12 €</p>",
    });
    expect(sent.raw).not.toMatch(/[^\x00-\x7f]/);
    const m = parseMessage(sent.raw);
    expect(m.subject).toBe("Café meeting ☕ about the très long subject line that needs several encoded words");
    expect(m.from?.name).toBe("Agent Zoë");
    expect(m.disclosure.agentOf[0]).toEqual({ name: "José Müller, CEO", address: "jose@acme.example" });
    expect(m.text).toContain("Prix: 12 € — merci.\r\nA line with trailing space \r\nend");
    expect(m.html).toContain("12 €");
  });

  it("refuses intents that do not match the envelope", async () => {
    await expect(composeMessage({ ...base, from: "other@acme.example", intent: propose(), signingKey: signingKey("acme.example") })).rejects.toThrow(/intent.from/);
    await expect(composeMessage({ ...base, to: ["someone@else.example"], intent: propose(), signingKey: signingKey("acme.example") })).rejects.toThrow(/not a recipient/);
    await expect(composeMessage({ ...base, intent: propose() })).rejects.toThrow(/must be signed/);
    await expect(composeMessage({ ...base, agentOf: [] })).rejects.toThrow(/agentOf/);
  });

  it("detects a tampered intent", async () => {
    const sent = await composeMessage({ ...base, intent: propose(), signingKey: signingKey("acme.example") });
    const m = parseMessage(sent.raw);
    const bytes = new Uint8Array(m.intentPart!.bytes);
    const i = bytes.length - 3;
    bytes[i] = bytes[i]! ^ 1;
    const r = await verifyIntentSignature(m.disclosure.signature, bytes, publicKeys("acme.example"));
    expect(r.status).toBe("invalid");
  });

  it("downgrades unsigned intents and replayed intents sent to another receiver", async () => {
    const unsigned = await composeMessage({ ...base, intent: propose(), allowUnsigned: true });
    const u = await readIntent(parseMessage(unsigned.raw), { keys: publicKeys("acme.example"), receivingAddress: "scheduling@globex.example" });
    expect(u.status).toBe("unsigned");
    expect(u.effectiveType).toBe("info.share");

    const signed = await composeMessage({ ...base, intent: propose(), signingKey: signingKey("acme.example") });
    const r = await readIntent(parseMessage(signed.raw), { keys: publicKeys("acme.example"), receivingAddress: "ap@globex.example" });
    expect(r.status).toBe("mismatch");
    expect(r.intent).toBeUndefined();

    // Same signed part, but the From header rewritten by an attacker.
    const forged = signed.raw.replace("From: Scheduling Agent <scheduler@acme.example>", "From: Evil <evil@acme.example>");
    const f = await readIntent(parseMessage(forged), { keys: publicKeys("acme.example"), receivingAddress: "scheduling@globex.example" });
    expect(f.status).toBe("mismatch");
  });

  it("composeReply increments hops and threads the reply", async () => {
    const first = parseMessage((await composeMessage({ ...base, intent: propose(), signingKey: signingKey("acme.example"), messageId: "<p1@acme.example>" })).raw);
    const reply = await composeReply(first, {
      from: "scheduling@globex.example",
      agentOf: ["lee@globex.example"],
      autonomy: "autonomous",
      text: "Tue 15 Dec works.",
    });
    const m = parseMessage(reply.raw);
    expect(m.disclosure.hops).toBe(1);
    expect(m.disclosure.autoSubmitted).toBe("auto-replied");
    expect(m.subject).toBe("Re: Intro call");
    expect(m.inReplyTo).toBe("<p1@acme.example>");
    expect(m.references).toEqual(["<p1@acme.example>"]);
    expect(m.to[0]?.address).toBe("scheduler@acme.example");

    const tenth = parseMessage(reply.raw.replace("Mailpact-Hops: 1", "Mailpact-Hops: 10"));
    await expect(composeReply(tenth, { from: "scheduler@acme.example", agentOf: ["dana@acme.example"], autonomy: "autonomous", text: "x" })).rejects.toThrow(/Hops/);
  });

  it("works with a freshly generated key", async () => {
    const { signingKey: key, publicJwk } = await generateSigningKey("fresh-1");
    const sent = await composeMessage({ ...base, intent: propose(), signingKey: key });
    const r = await readIntent(parseMessage(sent.raw), { keys: buildKeysFile([publicJwk]), receivingAddress: "scheduling@globex.example" });
    expect(r.status).toBe("verified");
    expect(() => buildKeysFile([{ kty: "OKP", d: "secret" }])).toThrow(/private/);
  });
});

describe("intent rules", () => {
  it("requires the exact Mailpact context", () => {
    expect(() => createIntent({ type: "info.share", summary: "x", from: "a@b.example", to: ["c@d.example"], created: "yesterday" })).toThrow(/created/);
    const r = extractIntent({ "@context": "https://evil.example/ctx", "@graph": [] });
    expect(r.error).toMatch(/@context/);
  });

  it("finds the one Intent inside a @graph", () => {
    const intent = propose();
    const { "@context": _c, ...node } = intent;
    const r = extractIntent({ "@context": MAILPACT_CONTEXT, "@graph": [{ "@type": "Event", name: "Intro" }, node] });
    expect(r.intent).toEqual({ "@context": MAILPACT_CONTEXT, ...node });
    expect(r.others).toEqual([{ "@type": "Event", name: "Intro" }]);
  });

  it("treats unknown types as info.share and matches patterns", () => {
    expect(effectiveType("com.acme.quote.request")).toBe("info.share");
    expect(effectiveType("com.acme.quote.request", ["com.acme.*"])).toBe("com.acme.quote.request");
    expect(typeMatches("schedule.*", "schedule.accept")).toBe(true);
    expect(typeMatches("schedule.*", "schedules.accept")).toBe(false);
  });
});

describe("DKIM and authentication results", () => {
  it("checks that DKIM covers the disclosure headers", async () => {
    const sent = await composeMessage({ ...base, intent: propose(), signingKey: signingKey("acme.example") });
    const good = parseMessage(`DKIM-Signature: v=1; d=acme.example; s=s; h=${sent.dkimHeaders.join(":")}; b=x\r\n${sent.raw}`);
    expect(checkDkimCoverage(good.headers, "scheduler@acme.example")).toMatchObject({ ok: true, domain: "acme.example" });
    const bad = parseMessage(`DKIM-Signature: v=1; d=acme.example; s=s; h=From:To:Subject; b=x\r\n${sent.raw}`);
    const cov = checkDkimCoverage(bad.headers, "scheduler@acme.example");
    expect(cov.ok).toBe(false);
    expect(cov.missing).toContain("agent-of");
    const unaligned = parseMessage(`DKIM-Signature: v=1; d=other.example; s=s; h=${sent.dkimHeaders.join(":")}; b=x\r\n${sent.raw}`);
    expect(checkDkimCoverage(unaligned.headers, "scheduler@acme.example").ok).toBe(false);
  });

  it("reads only our own server's Authentication-Results", () => {
    const raw =
      "Authentication-Results: evil.example; dkim=pass header.d=acme.example; dmarc=pass\r\n" +
      "Authentication-Results: mx.globex.example; dkim=pass (good) header.d=acme.example header.s=s1; spf=pass smtp.mailfrom=acme.example; dmarc=pass header.from=acme.example\r\n" +
      "From: a@acme.example\r\n\r\nhi";
    const m = parseMessage(raw);
    const ours = readAuthenticationResults(m.headers, "mx.globex.example");
    expect(ours).toEqual({ dkim: [{ result: "pass", domain: "acme.example" }], spf: "pass", dmarc: "pass" });
    expect(senderAuthenticated(ours, "a@acme.example")).toBe(true);
    const onlyForged = parseMessage(raw.split("\r\n").filter((l) => !l.includes("mx.globex")).join("\r\n"));
    expect(senderAuthenticated(readAuthenticationResults(onlyForged.headers, "mx.globex.example"), "a@acme.example")).toBe(false);
  });
});

describe("Authentication-Results with header.i only", () => {
  it("takes the DKIM domain from header.i when header.d is missing (Gmail, mailauth)", () => {
    const raw = [
      "Authentication-Results: mx.globex.example;",
      " dkim=pass header.i=@acme.example header.s=mp1 header.a=rsa-sha256 header.b=TXuCNlsq;",
      " spf=softfail smtp.mailfrom=a@acme.example;",
      " dmarc=pass header.from=acme.example",
      "From: a@acme.example",
      "To: b@globex.example",
      "Subject: hi",
      "",
      "hello",
    ].join("\r\n");
    const auth = readAuthenticationResults(parseMessage(raw).headers, "mx.globex.example");
    expect(auth.dkim).toEqual([{ result: "pass", domain: "acme.example", b: "TXuCNlsq" }]);
    expect(senderAuthenticated(auth, "a@acme.example")).toBe(true);
    expect(senderAuthenticated(auth, "a@evil.example")).toBe(false);
  });
});

describe("addresses", () => {
  it("parses common address-list forms", () => {
    expect(parseAddressList('"Lee, Sam" <sam@x.example>, dana@acme.example (Dana), Team: a@t.example, b@t.example;')).toEqual([
      { name: "Lee, Sam", address: "sam@x.example" },
      { address: "dana@acme.example" },
      { address: "a@t.example" },
      { address: "b@t.example" },
    ]);
    expect(formatAddress({ name: "Lee, Sam", address: "sam@x.example" })).toBe('"Lee, Sam" <sam@x.example>');
  });
});

describe("DKIM coverage counts only signatures that passed", () => {
  // Seen live: the sending service changed Message-ID, so our signature (covering
  // Agent-of) failed while the service's own signature (not covering it) passed.
  const raw = (ar: string) =>
    [
      `Authentication-Results: mx.globex.example; ${ar}; dmarc=pass header.from=acme.example`,
      "DKIM-Signature: v=1; d=acme.example; s=relay; h=From:To:Subject; b=RELAYsigAAAA; bh=x",
      "DKIM-Signature: v=1; d=acme.example; s=mp1; h=Agent-of:Mailpact-Version:From; b=OURSsigBBBB; bh=x",
      "From: a@acme.example",
      "To: b@globex.example",
      "Agent-of: owner@acme.example",
      "Mailpact-Version: 0.1",
      "",
      "hi",
    ].join("\r\n");
  const cover = (ar: string) => {
    const m = parseMessage(raw(ar));
    return checkDkimCoverage(m.headers, "a@acme.example", readAuthenticationResults(m.headers, "mx.globex.example"));
  };
  it("refuses coverage from a signature that failed", () => {
    expect(cover('dkim=pass header.i=@acme.example header.b="RELAYsig"; dkim=fail header.i=@acme.example header.b="OURSsigB"').ok).toBe(false);
  });
  it("accepts coverage from the signature that passed", () => {
    expect(cover('dkim=fail header.i=@acme.example header.b="RELAYsig"; dkim=pass header.i=@acme.example header.b="OURSsigB"').ok).toBe(true);
  });
  it("without header.b, mixed results prove nothing", () => {
    expect(cover("dkim=pass header.d=acme.example; dkim=fail header.d=acme.example").ok).toBe(false);
    expect(cover("dkim=pass header.d=acme.example; dkim=pass header.d=acme.example").ok).toBe(true);
  });
});

describe("attachment file names", () => {
  const base = {
    from: "agent@acme.example",
    to: ["bob@globex.example"],
    subject: "Files",
    agentOf: ["alice@acme.example"],
    autonomy: "autonomous" as const,
    text: "Two files attached.",
  };

  it("round-trips plain, non-English and very long names (RFC 2231)", async () => {
    const names = ["report.pdf", "Café menu.pdf", `${"Résumé de l'année ".repeat(6)}.txt`];
    const m = await composeMessage({
      ...base,
      attachments: names.map((filename) => ({ filename, contentType: "text/plain", content: "hello" })),
    });
    for (const line of m.raw.split("\r\n")) expect(line.length).toBeLessThanOrEqual(998);
    const parsed = parseMessage(m.raw);
    expect(parsed.attachments.map((a) => a.filename)).toEqual(names);
  });

  it("refuses a content type that could add header lines", async () => {
    await expect(
      composeMessage({ ...base, attachments: [{ filename: "a.txt", contentType: "text/plain\r\nBcc: x@y.example", content: "x" }] }),
    ).rejects.toThrow(/one line/);
  });
});

describe("Agent-of alignment", () => {
  it("relies only on addresses whose domain signed the message", async () => {
    const { agentOfAlignment } = await import("../src/index.js");
    const auth = { dkim: [{ result: "pass", domain: "service.example" }, { result: "fail", domain: "gmail.example" }] };
    expect(agentOfAlignment([{ address: "bot+owner@service.example" }, { address: "dana@mail.service.example" }, { address: "dana@gmail.example" }], auth)).toEqual({
      aligned: ["bot+owner@service.example", "dana@mail.service.example"],
      unaligned: ["dana@gmail.example"],
    });
  });
});

describe("List-Unsubscribe", () => {
  it("takes an address or a mailto: URI and always writes a URI", async () => {
    for (const mailto of ["stop@acme.example", "mailto:stop@acme.example?subject=stop"]) {
      const m = parseMessage((await composeMessage({ ...base, listUnsubscribe: { mailto } })).raw);
      expect(m.disclosure.listUnsubscribe).toMatch(/^<mailto:stop@acme\.example/);
    }
  });
});
