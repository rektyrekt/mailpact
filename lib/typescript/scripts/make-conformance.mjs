// Regenerates spec/conformance/: test messages, keys and expected receiver decisions that
// every Mailpact implementation should reproduce. Run: npm run build && npm run conformance
// Inputs are fixed (ids, dates, Message-IDs) and Ed25519 signatures are deterministic, so the
// output only changes when the inputs or the library change. CI checks it is current.
//
// The expected results below are written by hand from the spec, not copied from what this
// library does: the script refuses to write anything if the library disagrees with them.
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { FlattenedSign, importJWK } from "jose";
import { MemoryReplayStore, buildKeysFile, composeMessage, createIntent, evaluateIncoming, parseMessage } from "../dist/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, "..", "..", "..", "spec", "conformance");
const priv = JSON.parse(await readFile(join(here, "..", "test", "fixtures", "example-private-keys.json"), "utf8"));
const pub = ({ d, ...rest }) => rest;
const acme = { privateKey: priv["acme.example"], kid: priv["acme.example"].kid, alg: "EdDSA" };
const globex = { privateKey: priv["globex.example"], kid: priv["globex.example"].kid, alg: "EdDSA" };

const NOW = "2026-12-08T14:03:00Z";
const AUTHSERV = "mx.globex.example";
const RECEIVER = "scheduling@globex.example";
const ALLOW = ["schedule.*", "info.*", "document.send", "action.request", "mailpact.*"];

const keys = {
  "acme.example": buildKeysFile([pub(priv["acme.example"])]),
  "globex.example": buildKeysFile([pub(priv["globex.example"])]),
  // acme.example after rotating to a new key and revoking the old one.
  "acme-rotated.example": buildKeysFile([{ ...pub(priv["globex.example"]), kid: "acme-2027" }], [priv["acme.example"].kid]),
};

/** What the receiver's own mail server would add after checking DKIM/SPF/DMARC. */
function authHeader({ dkim = "acme.example", dmarc = "pass", fromDomain = "acme.example" } = {}) {
  const d = dkim ? `dkim=pass header.d=${dkim}` : "dkim=none";
  return `Authentication-Results: ${AUTHSERV}; ${d}; spf=pass smtp.mailfrom=${fromDomain}; dmarc=${dmarc} header.from=${fromDomain}\r\n`;
}
/** Stand-in for the sender's DKIM-Signature: only its d= and h= (covered headers) are read. */
function dkimHeader(domain, names) {
  return `DKIM-Signature: v=1; a=ed25519-sha256; d=${domain}; s=mps1; h=${names.join(":")}; bh=conformance; b=conformance\r\n`;
}

function intent(over = {}) {
  return createIntent({
    id: "urn:uuid:0e0b5c1a-1111-4c2d-9e3f-000000000001",
    type: "schedule.propose",
    summary: "30-minute intro call next week",
    from: "scheduler@acme.example",
    to: [RECEIVER],
    created: "2026-12-08T14:02:00Z",
    data: { duration_minutes: 30, slots: ["2026-12-15T15:00:00Z", "2026-12-16T18:00:00Z"] },
    replyTypes: ["schedule.accept", "schedule.decline"],
    ...over,
  });
}

let seq = 0;
async function agentMail({ intentOver = {}, text = "Dana would like a 30-minute intro call on Tue 15 Dec at 15:00 UTC or Wed 16 Dec at 18:00 UTC.", key = acme, from = "scheduler@acme.example", to = [RECEIVER], auth = {}, mutate } = {}) {
  seq++;
  const sent = await composeMessage({
    from,
    to,
    subject: "Intro call",
    date: new Date("2026-12-08T14:02:00Z"),
    messageId: `<c${seq}@${from.split("@")[1]}>`,
    agentOf: [`dana@${from.split("@")[1]}`],
    autonomy: "autonomous",
    text,
    intent: intent(intentOver),
    signingKey: key,
  });
  let raw = authHeader({ dkim: from.split("@")[1], fromDomain: from.split("@")[1], ...auth }) + dkimHeader(from.split("@")[1], sent.dkimHeaders) + sent.raw;
  if (mutate) raw = await mutate(raw, sent);
  return raw;
}

function personMail(text, auth) {
  seq++;
  return (
    authHeader({ dkim: "smallfirm.example", fromDomain: "smallfirm.example", ...auth }) +
    `From: Sam Lee <sam@smallfirm.example>\r\nTo: ${RECEIVER}\r\nSubject: Re: Intro call\r\nDate: Tue, 08 Dec 2026 14:02:30 +0000\r\nMessage-ID: <p${seq}@smallfirm.example>\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${text}\r\n`
  );
}

/** Replace the Mailpact-Signature with one over the same bytes but another protected header. */
async function resign(raw, sent, header) {
  const k = await importJWK(acme.privateKey, "EdDSA");
  const jws = await new FlattenedSign(sent.intentBytes).setProtectedHeader({ alg: "EdDSA", kid: acme.kid, ...header }).sign(k);
  return raw.replace(/Mailpact-Signature: [^\r\n]+(\r\n[ \t][^\r\n]+)*/, `Mailpact-Signature: ${jws.protected}..${jws.signature}`);
}

// Each case is one or more messages, read in order by one receiver with one replay store.
const cases = [
  { name: "valid-propose", description: "A signed, consistent, allowed, low-stakes intent is acted on.", steps: [{ raw: await agentMail(), expect: { action: "act", effective_type: "schedule.propose", signature: "valid" } }] },
  { name: "replay-same-sender", description: "The same intent from the same sender a second time is a replay.", steps: [
    { raw: await agentMail(), expect: { action: "act", effective_type: "schedule.propose" } },
    { raw: await agentMail(), expect: { action: "treat-as-info", effective_type: "info.share", reason: "replay" } },
  ] },
  { name: "replay-key-is-sender-plus-id", description: "Another sender using the same intent id first does not block the real sender (replay key = sender + id).", steps: [
    { raw: await agentMail({ from: "scheduler@globex-partner.example", key: globex, intentOver: { from: "scheduler@globex-partner.example" } }), keys_domain: "globex.example", expect: { action: "act", effective_type: "schedule.propose" } },
    { raw: await agentMail(), expect: { action: "act", effective_type: "schedule.propose" } },
  ] },
  { name: "tampered-intent", description: "Changing the intent bytes after signing breaks the signature.", steps: [{ raw: await agentMail({ mutate: (raw) => {
    // Swap the base64 intent part for one with a different duration, keeping the old signature.
    const m = /Content-Purpose: Machine-readable\r\n(?:[^\r\n]+\r\n)*\r\n([A-Za-z0-9+/=\r\n]+?)\r\n--/.exec(raw);
    const json = Buffer.from(m[1].replace(/\r\n/g, ""), "base64").toString("utf8").replace(/("duration_minutes":\s*)30/, "$190");
    if (!json.includes("90")) throw new Error("tamper failed");
    return raw.replace(m[1], Buffer.from(json).toString("base64").replace(/.{76}/g, "$&\r\n"));
  } }), expect: { action: "treat-as-info", effective_type: "info.share", signature: "invalid" } }] },
  { name: "signature-without-typ", description: "A signature by the right key but without typ mailpact-intent is refused.", steps: [{ raw: await agentMail({ mutate: (raw, sent) => resign(raw, sent, {}) }), expect: { action: "treat-as-info", effective_type: "info.share", signature: "malformed" } }] },
  { name: "signature-other-typ", description: "A signature made for another purpose (typ JWT) can't be reused as an intent signature.", steps: [{ raw: await agentMail({ mutate: (raw, sent) => resign(raw, sent, { typ: "JWT" }) }), expect: { action: "treat-as-info", effective_type: "info.share", signature: "malformed" } }] },
  { name: "revoked-key", description: "A signature by a key the domain lists as revoked is refused.", steps: [{ raw: await agentMail(), keys_domain: "acme-rotated.example", expect: { action: "treat-as-info", effective_type: "info.share", signature: "revoked" } }] },
  { name: "wrong-domain-keys", description: "Keys of another domain don't verify the signature.", steps: [{ raw: await agentMail(), keys_domain: "globex.example", expect: { action: "treat-as-info", effective_type: "info.share", signature: "unknown-key" } }] },
  { name: "dmarc-fail", description: "Without DKIM/DMARC passing for the From domain, a validly signed intent is still not acted on.", steps: [{ raw: await agentMail({ auth: { dkim: null, dmarc: "fail" } }), expect: { action: "treat-as-info", effective_type: "info.share" } }] },
  { name: "not-addressed-to-receiver", description: "An intent signed for someone else, delivered here (for example as a Bcc or a forward), is refused.", steps: [{ raw: await agentMail({ to: ["someone-else@globex.example"], intentOver: { to: ["someone-else@globex.example"] } }), expect: { action: "treat-as-info", effective_type: "info.share" } }] },
  { name: "from-mismatch", description: "A signed intent copied into a message with a different From is refused.", steps: [{ raw: await agentMail({ from: "ceo@acme.example", intentOver: { from: "ceo@acme.example" }, mutate: (raw) => raw.replace(/\r\nFrom: [^\r\n]+/, "\r\nFrom: scheduler@acme.example") }), expect: { action: "treat-as-info", effective_type: "info.share" } }] },
  { name: "expired", description: "An intent past its expires time is refused.", steps: [{ raw: await agentMail({ intentOver: { expires: "2026-12-08T14:02:30Z" } }), expect: { action: "treat-as-info", effective_type: "info.share", reason: "expired" } }] },
  { name: "too-old", description: "An intent created more than 7 days ago is refused.", steps: [{ raw: await agentMail({ intentOver: { created: "2026-11-30T14:02:00Z" } }), expect: { action: "treat-as-info", effective_type: "info.share", reason: "too old" } }] },
  { name: "from-the-future", description: "An intent created more than 5 minutes in the future is refused.", steps: [{ raw: await agentMail({ intentOver: { created: "2026-12-08T14:09:00Z" } }), expect: { action: "treat-as-info", effective_type: "info.share", reason: "future" } }] },
  { name: "type-not-allowed", description: "A verified intent of a type the receiver's policy does not allow is just information.", steps: [{ raw: await agentMail({ intentOver: { type: "task.status", summary: "Progress update", data: { done: 3 } }, text: "Progress update: 3 items done." }), expect: { action: "treat-as-info", effective_type: "info.share" } }] },
  { name: "money-needs-a-person", description: "A verified, allowed intent that moves money waits for a person.", steps: [{ raw: await agentMail({ intentOver: { type: "action.request", summary: "Pay invoice 2231", data: { invoice: "2231", amount: "120.00", currency: "USD" } }, text: "Please pay invoice 2231 for USD 120.00." }), expect: { action: "ask-human", effective_type: "action.request" } }] },
  { name: "sender-asks-for-approval", description: "requires: human-approval makes a person decide even for low-stakes types.", steps: [{ raw: await agentMail({ intentOver: { requires: "human-approval" } }), expect: { action: "ask-human", effective_type: "schedule.propose" } }] },
  { name: "unknown-extension-type", description: "An unrecognized extension type is read as info.share.", steps: [{ raw: await agentMail({ intentOver: { type: "com.acme.quote.request", summary: "Quote for 3 widgets", data: { items: 3 } }, text: "Could you send a quote for 3 widgets?" }), expect: { action: "act", effective_type: "info.share" } }] },
  { name: "verified-stop-intent", description: "A verified mailpact.stop intent stops the agent.", steps: [{ raw: await agentMail({ intentOver: { type: "mailpact.stop", summary: "Stop sending to this address", data: {} }, text: "Please stop sending to this address." }), expect: { action: "stop", effective_type: "mailpact.stop" } }] },
  { name: "person-stop-dmarc-pass", description: "A person's plain STOP reply, proven by DMARC, stops the agent.", steps: [{ raw: personMail("STOP"), expect: { action: "stop", effective_type: "mailpact.stop" } }] },
  { name: "person-stop-forged", description: "A plain STOP reply whose From address is not proven goes to a person instead of stopping the agent.", steps: [{ raw: personMail("Please stop emailing me", { dkim: "attacker.example", dmarc: "fail" }), expect: { action: "ask-human", effective_type: "mailpact.stop" } }] },
  { name: "stop-only-in-quote", description: "STOP inside quoted text is not a stop request.", steps: [{ raw: personMail("Tuesday works for me.\r\n\r\nOn Mon, the agent wrote:\r\n> Reply STOP to stop messages from this agent."), expect: { action: "treat-as-info", effective_type: "info.share" } }] },
];

// Check every expectation against this library before writing anything.
const failures = [];
for (const c of cases) {
  const replayStore = new MemoryReplayStore(() => Date.parse(NOW));
  for (const [i, s] of c.steps.entries()) {
    const d = await evaluateIncoming(parseMessage(s.raw), {
      receivingAddress: RECEIVER,
      keys: keys[s.keys_domain ?? "acme.example"],
      auth: { trustedAuthservId: AUTHSERV },
      policy: { allow: ALLOW },
      replayStore,
      consistency: () => true,
      now: () => Date.parse(NOW),
    });
    const got = { action: d.action, effective_type: d.effectiveType, signature: d.reading?.signature?.status };
    const e = s.expect;
    const bad = got.action !== e.action || got.effective_type !== e.effective_type || (e.signature && got.signature !== e.signature) || (e.reason && !d.reasons.join(" ").includes(e.reason));
    if (bad) failures.push(`${c.name} step ${i + 1}: expected ${JSON.stringify(e)}, got ${JSON.stringify(got)} (${d.reasons.join("; ")})`);
  }
}
if (failures.length) {
  console.error(failures.join("\n"));
  process.exit(1);
}

await rm(join(out, "messages"), { recursive: true, force: true });
await mkdir(join(out, "messages"), { recursive: true });
await mkdir(join(out, "keys"), { recursive: true });
for (const [domain, file] of Object.entries(keys)) await writeFile(join(out, "keys", `${domain}.json`), JSON.stringify(file, null, 2) + "\n");
const index = {
  mailpact: "0.1",
  description: "Receiver conformance cases for Mailpact v0.1. See README.md.",
  now: NOW,
  receiving_address: RECEIVER,
  trusted_authserv_id: AUTHSERV,
  policy: { allow: ALLOW },
  consistency: "assume-consistent",
  cases: [],
};
for (const c of cases) {
  const steps = [];
  for (const [i, s] of c.steps.entries()) {
    const file = `messages/${c.name}${c.steps.length > 1 ? `-${i + 1}` : ""}.eml`;
    await writeFile(join(out, file), s.raw);
    steps.push({ message: file, keys: `keys/${s.keys_domain ?? "acme.example"}.json`, expect: s.expect });
  }
  index.cases.push({ name: c.name, description: c.description, steps });
}
await writeFile(join(out, "cases.json"), JSON.stringify(index, null, 2) + "\n");
console.log(`Wrote ${cases.length} conformance cases to ${out}`);
