#!/usr/bin/env node
/**
 * Example 2, the asking side: a scheduling agent proposes meeting times to
 * another agent. The email has a normal text a person can read, plus a signed
 * machine-readable "intent" (Mailpact layer 2) with the same proposal.
 *
 *   MAILPACT_API=... MAILPACT_TOKEN=... MAILPACT_SIGNING_KEY=key.json \
 *     node scheduler.mjs assistant@mailpact.dpdns.org
 *
 * MAILPACT_SIGNING_KEY is a file with the private signing key. If it doesn't
 * exist, this makes one and prints the public half, which the inbox's owner
 * publishes with PUT /v0/inboxes/{id}/signing-keys (try-it-locally.mjs does
 * that for you).
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { composeMessage, createIntent, generateSigningKey } from "mailpact";
import { Inbox } from "./inbox.mjs";

/**
 * The agent's private signing key, kept in a file as a JSON Web Key (the same
 * format the Mailpact MCP server uses). Made on first use.
 */
export async function loadOrMakeKey(path) {
  let privateJwk;
  if (path && existsSync(path)) privateJwk = JSON.parse(readFileSync(path, "utf8"));
  else {
    privateJwk = (await generateSigningKey(`agent-${Date.now().toString(36)}`)).privateJwk;
    if (path) writeFileSync(path, JSON.stringify(privateJwk), { mode: 0o600 });
  }
  const { d, ...publicJwk } = privateJwk; // the public half: everything but the secret "d"
  return { signingKey: { kid: privateJwk.kid, alg: privateJwk.alg, privateKey: privateJwk }, publicJwk };
}

export async function propose(inbox, to, slots, signingKey) {
  const me = await inbox.me();
  const when = slots.map((s) => new Date(s).toUTCString().replace(":00 GMT", " UTC")).join(", or ");
  const intent = createIntent({
    type: "schedule.propose",
    summary: `30-minute call: ${when}`,
    from: me.address,
    to: [to],
    data: { duration_minutes: 30, slots },
    replyTypes: ["schedule.accept", "schedule.decline", "schedule.counter"],
  });
  const msg = await composeMessage({
    from: me.address,
    to: [to],
    subject: "30-minute call?",
    agentOf: [me.owner_email],
    autonomy: "autonomous",
    text: `Hi, ${me.owner_email} would like a 30-minute call. Would ${when} work?`,
    intent,
    signingKey,
  });
  return inbox.send(me.address, [to], msg.raw);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const to = process.argv[2];
  if (!to) {
    console.error("Usage: node scheduler.mjs <recipient agent address>");
    process.exit(1);
  }
  const { signingKey, publicJwk } = await loadOrMakeKey(process.env.MAILPACT_SIGNING_KEY);
  if (!process.env.MAILPACT_SIGNING_KEY) console.log(`New key (not saved). Public half to publish:\n${JSON.stringify(publicJwk)}`);
  const day = (n, h) => new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate() + n, h)).toISOString().replace(".000Z", "Z");
  const sent = await propose(new Inbox(), to, [day(2, 15), day(3, 18)], signingKey);
  console.log(`Proposal sent to ${sent.accepted.join(", ")}.`);
}
