/**
 * Runs the shared conformance cases (spec/conformance/) and checks the repo's examples
 * against the JSON Schemas (spec/schemas/). The Python library runs the same files.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import Ajv2020 from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import { MemoryReplayStore, evaluateIncoming, extractIntent, parseMessage } from "../src/index.js";
import { repoRoot } from "./helpers.js";

const conf = join(repoRoot, "spec", "conformance");
const index = JSON.parse(readFileSync(join(conf, "cases.json"), "utf8"));
const read = (p: string) => readFileSync(join(conf, p));

describe("conformance cases (spec/conformance/cases.json)", () => {
  for (const c of index.cases) {
    it(`${c.name}: ${c.description}`, async () => {
      const replayStore = new MemoryReplayStore(() => Date.parse(index.now));
      for (const step of c.steps) {
        const d = await evaluateIncoming(parseMessage(read(step.message)), {
          receivingAddress: index.receiving_address,
          keys: JSON.parse(read(step.keys).toString("utf8")),
          auth: { trustedAuthservId: index.trusted_authserv_id },
          policy: { allow: index.policy.allow },
          replayStore,
          consistency: () => true,
          now: () => Date.parse(index.now),
        });
        expect({ action: d.action, effective_type: d.effectiveType }, step.message).toEqual({ action: step.expect.action, effective_type: step.expect.effective_type });
        if (step.expect.signature) expect(d.reading?.signature?.status, step.message).toBe(step.expect.signature);
        if (step.expect.reason) expect(d.reasons.join(" "), step.message).toContain(step.expect.reason);
      }
    });
  }
});

describe("JSON Schemas (spec/schemas/)", () => {
  const ajv = new Ajv2020.default({ allErrors: true, strict: true });
  const schema = (name: string) => ajv.compile(JSON.parse(readFileSync(join(repoRoot, "spec", "schemas", name), "utf8")));
  const intentSchema = schema("intent.schema.json");
  const policySchema = schema("policy.schema.json");
  const keysSchema = schema("keys.schema.json");
  const json = (...p: string[]) => JSON.parse(readFileSync(join(repoRoot, ...p), "utf8"));

  it("every example and conformance intent matches the intent schema", async () => {
    const intents = [json("examples", "intent-schedule-propose.json"), json("examples", "intent-schedule-accept.json")];
    for (const c of index.cases)
      for (const s of c.steps) {
        const m = parseMessage(read(s.message));
        if (m.intentPart) intents.push(extractIntent(JSON.parse(Buffer.from(m.intentPart.bytes).toString("utf8"))).intent);
      }
    expect(intents.length).toBeGreaterThan(15);
    for (const i of intents) expect(intentSchema(i), JSON.stringify(intentSchema.errors)).toBe(true);
  });

  it("the schemas refuse what the libraries refuse", () => {
    const good = json("examples", "intent-schedule-propose.json");
    for (const bad of [{ ...good, "@context": "https://evil.example/ctx" }, { ...good, summary: "two\nlines" }, { ...good, to: [] }, { ...good, requires: "maybe" }, { ...good, type: "nodot" }])
      expect(intentSchema(bad)).toBe(false);
    expect(keysSchema({ keys: [{ kty: "OKP", crv: "Ed25519", kid: "k", x: "x", d: "secret" }] })).toBe(false);
    expect(policySchema({ mailpact: "0.1", accepts_agent_mail: true, keys: "http://plain.example/k.json" })).toBe(false);
  });

  it("the spec's policy and every keys file match their schemas", () => {
    const specPolicy = {
      mailpact: "0.1",
      accepts_agent_mail: true,
      addresses: { "scheduling@acme.example": ["schedule.*", "info.request"], "ap@acme.example": ["document.send", "mailpact.*"] },
      default: "human",
      rate_limit: { per_sender_per_day: 50 },
      require: ["mailpact-signature"],
      keys: "https://acme.example/.well-known/mailpact-keys.json",
      abuse_contact: "agent-abuse@acme.example",
    };
    expect(policySchema(specPolicy), JSON.stringify(policySchema.errors)).toBe(true);
    for (const f of ["acme.example.json", "globex.example.json", "acme-rotated.example.json"]) expect(keysSchema(JSON.parse(read(`keys/${f}`).toString())), f).toBe(true);
    for (const f of ["acme.example.mailpact-keys.json", "globex.example.mailpact-keys.json"]) expect(keysSchema(json("examples", "signed", f)), f).toBe(true);
  });
});

