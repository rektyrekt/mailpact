import { describe, expect, it } from "vitest";
import { inspectUnverifiedIntent, parseMessage, readIntent, validateIntent } from "../src/index.js";
import { example, exampleJson, publicKeys } from "./helpers.js";

describe("repo examples (examples/*.eml)", () => {
  it("A: agent to human is Mailpact-Disclose with no intent", () => {
    const m = parseMessage(example("a-agent-to-human.eml"));
    expect(m.conformance).toBe("disclose");
    expect(m.problems).toEqual([]);
    expect(m.from).toEqual({ name: "Scheduling Agent", address: "scheduler@acme.example" });
    expect(m.disclosure.isAgent).toBe(true);
    expect(m.disclosure.agentOf).toEqual([{ name: "Dana Ruiz", address: "dana@acme.example" }]);
    expect(m.disclosure.version).toBe("0.1");
    expect(m.disclosure.autonomy).toBe("autonomous");
    expect(m.disclosure.hops).toBe(0);
    expect(m.disclosure.autoSubmitted).toBe("auto-generated");
    expect(m.disclosure.listUnsubscribePost).toBe("List-Unsubscribe=One-Click");
    expect(m.intentPart).toBeUndefined();
    expect(m.text).toContain("Sent by an AI agent on behalf of Dana Ruiz");
  });

  it("B: the intent part holds exactly intent-schedule-propose.json", () => {
    const m = parseMessage(example("b-agent-to-agent-propose.eml"));
    expect(m.conformance).toBe("structured");
    expect(m.problems).toEqual([]);
    expect(m.intentPart?.inAlternative).toBe(true);
    const intent = inspectUnverifiedIntent(m);
    expect(intent).toEqual(exampleJson("intent-schedule-propose.json"));
    expect(validateIntent(intent).ok).toBe(true);
    expect(m.text).toContain("30-minute intro call");
  });

  it("C: the reply carries hops 1, auto-replied and the accept intent", () => {
    const m = parseMessage(example("c-agent-to-agent-accept.eml"));
    expect(m.disclosure.hops).toBe(1);
    expect(m.disclosure.autoSubmitted).toBe("auto-replied");
    expect(m.inReplyTo).toBe("<b1@acme.example>");
    expect(inspectUnverifiedIntent(m)).toEqual(exampleJson("intent-schedule-accept.json"));
  });

  it("the placeholder signatures in B and C do not verify, so they fall back to info.share", async () => {
    const b = await readIntent(parseMessage(example("b-agent-to-agent-propose.eml")), {
      keys: publicKeys("acme.example"),
      receivingAddress: "scheduling@globex.example",
    });
    expect(b.status).toBe("bad-signature");
    expect(b.effectiveType).toBe("info.share");
    expect(b.intent).toBeUndefined();
  });

  it("intent JSON files validate", () => {
    expect(validateIntent(exampleJson("intent-schedule-propose.json"))).toEqual({ ok: true, errors: [] });
    expect(validateIntent(exampleJson("intent-schedule-accept.json"))).toEqual({ ok: true, errors: [] });
  });
});

describe("signed examples (examples/signed/*.eml)", () => {
  it("B verifies with acme.example's published keys", async () => {
    const m = parseMessage(example("signed/b-agent-to-agent-propose.eml"));
    const keys = JSON.parse(example("signed/acme.example.mailpact-keys.json").toString("utf8"));
    const r = await readIntent(m, { keys, receivingAddress: "scheduling@globex.example" });
    expect(r.status).toBe("verified");
    expect(r.intent).toEqual(exampleJson("intent-schedule-propose.json"));
  });

  it("C verifies with globex.example's keys and carries a calendar invite", async () => {
    const m = parseMessage(example("signed/c-agent-to-agent-accept.eml"));
    const keys = JSON.parse(example("signed/globex.example.mailpact-keys.json").toString("utf8"));
    const r = await readIntent(m, { keys, receivingAddress: "scheduler@acme.example" });
    expect(r.status).toBe("verified");
    expect(r.intent).toEqual(exampleJson("intent-schedule-accept.json"));
    expect(m.disclosure.hops).toBe(1);
    expect(m.attachments).toHaveLength(1);
    expect(m.attachments[0]!.contentType).toBe("text/calendar");
    expect(new TextDecoder().decode(m.attachments[0]!.bytes)).toContain("DTSTART:20261215T150000Z");
  });

  it("B does not verify with the wrong domain's keys", async () => {
    const m = parseMessage(example("signed/b-agent-to-agent-propose.eml"));
    const r = await readIntent(m, { keys: publicKeys("globex.example"), receivingAddress: "scheduling@globex.example" });
    expect(r.status).toBe("bad-signature");
    expect(r.signature?.status).toBe("unknown-key");
  });

  it("survives a relay that rewrites CRLF to LF", async () => {
    const lf = example("signed/b-agent-to-agent-propose.eml").toString("latin1").replace(/\r\n/g, "\n");
    const r = await readIntent(parseMessage(Buffer.from(lf, "latin1")), {
      keys: publicKeys("acme.example"),
      receivingAddress: "scheduling@globex.example",
    });
    expect(r.status).toBe("verified");
  });
});
