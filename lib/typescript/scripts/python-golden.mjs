import { writeFileSync } from "node:fs";
import { generateKeyPair, exportJWK } from "jose";
// Writes the fixtures the Python library tests against (lib/python/tests/fixtures).
// Run from lib/typescript after `npm run build`: node scripts/python-golden.mjs
const lib = await import(new URL("../dist/index.js", import.meta.url).href);
const out = new URL("../../python/tests/fixtures", import.meta.url).pathname;
const ed = await lib.generateSigningKey("golden-ed");
const { privateKey: ecPriv, publicKey: ecPub } = await generateKeyPair("ES256", { extractable: true });
const ecPrivJwk = { ...(await exportJWK(ecPriv)), kid: "golden-ec", alg: "ES256", use: "sig" };
const ecPubJwk = { ...(await exportJWK(ecPub)), kid: "golden-ec", alg: "ES256", use: "sig" };
const date = new Date("2026-12-18T15:04:05Z");
const intent = lib.createIntent({
  id: "urn:uuid:11111111-2222-4333-8444-555555555555",
  type: "schedule.propose",
  summary: "Réunion mardi 10:00 ou mercredi 14:00 ?",
  from: "scheduler@acme.example",
  to: ["calendar@globex.example"],
  created: "2026-12-18T15:04:00Z",
  data: { slots: ["2026-12-22T10:00:00Z", "2026-12-23T14:00:00Z"], durationMinutes: 30, note: "émoji 🎉", nested: { ok: true, n: null } },
  inReplyTo: null,
  replyTypes: ["schedule.accept", "schedule.decline"],
  requires: "none",
  expires: "2026-12-21T00:00:00Z",
});
const cases = {
  plain: {
    from: "Acme Scheduler <scheduler@acme.example>",
    to: ["calendar@globex.example", { name: "Lee, Sam", address: "sam@globex.example" }],
    cc: [{ name: "Zoë Ångström", address: "zoe@globex.example" }],
    subject: "Café meeting — next week? This subject is long enough that it has to be split into several encoded words",
    agentOf: [{ name: "Dana Lee", address: "dana@acme.example" }],
    agentAttribution: { principal: "dana@acme.example", model: "test", note: "x".repeat(120) },
    autonomy: "human-reviewed",
    text: "Hi Sam,\nWould Tuesday work? Ça va?\n" + "long line ".repeat(20) + "\n",
    html: "<p>Hi Sam, would <b>Tuesday</b> work?</p>",
    listUnsubscribe: { mailto: "stop@acme.example", https: "https://acme.example/stop", oneClick: true },
    aiProcessingPreference: "no-training",
    attachments: [
      { filename: "agenda.txt", contentType: "text/plain; charset=utf-8", content: "1. Hello\n2. Bye\n" },
      { filename: "Протокол встречи очень длинное имя файла для проверки.pdf", contentType: "application/pdf", content: "%PDF-1.4 fake" },
    ],
    date: date.toISOString(),
    messageId: "<golden-plain@acme.example>",
    inReplyTo: "<earlier@globex.example>",
    references: ["<first@globex.example>", "<earlier@globex.example>"],
    extraHeaders: [["X-Test", "yes"]],
  },
  structured: {
    from: "scheduler@acme.example",
    to: ["calendar@globex.example"],
    subject: "Meeting next week",
    agentOf: ["dana@acme.example"],
    autonomy: "autonomous",
    text: "Would Tuesday at 10:00 or Wednesday at 14:00 work?",
    intent,
    hops: 2,
    date: date.toISOString(),
    messageId: "<golden-structured@acme.example>",
  },
};
const results = {};
for (const [name, c] of Object.entries(cases)) {
  const m = await lib.composeMessage({ ...c, date: new Date(c.date), ...(c.intent ? { signingKey: ed.signingKey } : {}) });
  writeFileSync(`${out}/golden-${name}.eml`, m.raw);
  results[name] = { dkimHeaders: m.dkimHeaders, messageId: m.messageId };
}
// ES256: not deterministic, so the Python side only verifies it.
const es = await lib.composeMessage({ ...cases.structured, messageId: "<golden-es256@acme.example>", date, signingKey: { privateKey: ecPrivJwk, kid: "golden-ec", alg: "ES256" } });
writeFileSync(`${out}/golden-es256.eml`, es.raw);
writeFileSync(`${out}/golden.json`, JSON.stringify({ note: "Test-only keys, made fresh by lib/typescript/scripts/python-golden.mjs. Never use them for real mail.", cases, results, edPrivateJwk: ed.privateJwk, keys: lib.buildKeysFile([ed.publicJwk, ecPubJwk]) }, null, 2) + "\n");
