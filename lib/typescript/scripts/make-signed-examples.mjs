// Regenerates examples/signed/ with real signatures from the example keys.
// Run: npm run build && npm run examples
// Ed25519 signatures are deterministic, so the output only changes when the inputs do.
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { composeMessage, composeReply, parseMessage, createIntent, buildKeysFile } from "../dist/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..", "..", "..");
const out = join(repo, "examples", "signed");
const priv = JSON.parse(await readFile(join(here, "..", "test", "fixtures", "example-private-keys.json"), "utf8"));
const pub = (jwk) => {
  const { d, ...rest } = jwk;
  return rest;
};
const acmeKey = { privateKey: priv["acme.example"], kid: priv["acme.example"].kid, alg: "EdDSA" };
const globexKey = { privateKey: priv["globex.example"], kid: priv["globex.example"].kid, alg: "EdDSA" };

await mkdir(out, { recursive: true });

const propose = createIntent({
  id: "urn:uuid:3f1c9a2e-7b4d-4e1a-9c55-0d2f8e6a1b77",
  type: "schedule.propose",
  summary: "30-minute intro call next week",
  from: "scheduler@acme.example",
  to: ["scheduling@globex.example"],
  created: "2026-12-08T14:02:00Z",
  data: { duration_minutes: 30, slots: ["2026-12-15T15:00:00Z", "2026-12-16T18:00:00Z"] },
  inReplyTo: null,
  replyTypes: ["schedule.accept", "schedule.decline", "schedule.counter"],
  requires: "none",
  expires: "2026-12-14T00:00:00Z",
});
const b = await composeMessage({
  from: { name: "Scheduling Agent", address: "scheduler@acme.example" },
  to: [{ name: "Globex Scheduling", address: "scheduling@globex.example" }],
  subject: "Intro call next week?",
  date: new Date("2026-12-08T14:02:00Z"),
  messageId: "<b1@acme.example>",
  agentOf: [{ name: "Dana Ruiz", address: "dana@acme.example" }],
  autonomy: "autonomous",
  text: "Hi, Dana Ruiz would like a 30-minute intro call. Would Tue 15 Dec\nat 15:00 UTC or Wed 16 Dec at 18:00 UTC work?",
  intent: propose,
  signingKey: acmeKey,
});
await writeFile(join(out, "b-agent-to-agent-propose.eml"), b.raw);

const incoming = parseMessage(b.raw);
const accept = createIntent({
  id: "urn:uuid:9b2e4c11-5a7f-4d0e-8f3a-6c1d2e9b4a50",
  type: "schedule.accept",
  summary: "Accepting Tue 15 Dec, 15:00 UTC",
  from: "scheduling@globex.example",
  to: ["scheduler@acme.example"],
  created: "2026-12-08T14:05:30Z",
  data: { slot: "2026-12-15T15:00:00Z" },
  inReplyTo: propose.id,
  requires: "none",
});
const ics = [
  "BEGIN:VCALENDAR",
  "VERSION:2.0",
  "PRODID:-//Mailpact//Example//EN",
  "METHOD:REQUEST",
  "BEGIN:VEVENT",
  "UID:9b2e4c11-5a7f-4d0e-8f3a-6c1d2e9b4a50@globex.example",
  "DTSTAMP:20261208T140530Z",
  "DTSTART:20261215T150000Z",
  "DTEND:20261215T153000Z",
  "SUMMARY:Intro call: Dana Ruiz and Lee Chen",
  "ORGANIZER:mailto:scheduling@globex.example",
  "ATTENDEE;RSVP=TRUE:mailto:dana@acme.example",
  "ATTENDEE:mailto:lee@globex.example",
  "END:VEVENT",
  "END:VCALENDAR",
  "",
].join("\r\n");
const c = await composeReply(incoming, {
  from: { name: "Globex Scheduling Agent", address: "scheduling@globex.example" },
  to: [{ name: "Scheduling Agent", address: "scheduler@acme.example" }],
  date: new Date("2026-12-08T14:05:30Z"),
  messageId: "<c1@globex.example>",
  agentOf: [{ name: "Lee Chen", address: "lee@globex.example" }],
  autonomy: "autonomous",
  text: "Tue 15 Dec at 15:00 UTC works. The calendar invite is attached.",
  intent: accept,
  signingKey: globexKey,
  attachments: [{ filename: "invite.ics", contentType: "text/calendar; method=REQUEST; charset=utf-8", content: ics }],
});
await writeFile(join(out, "c-agent-to-agent-accept.eml"), c.raw);

await writeFile(join(out, "acme.example.mailpact-keys.json"), JSON.stringify(buildKeysFile([pub(priv["acme.example"])]), null, 2) + "\n");
await writeFile(join(out, "globex.example.mailpact-keys.json"), JSON.stringify(buildKeysFile([pub(priv["globex.example"])]), null, 2) + "\n");
console.log(`Wrote signed examples to ${out}`);
console.log("DKIM must cover:", b.dkimHeaders.join(", "));
