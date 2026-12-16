#!/usr/bin/env node
/**
 * Example 1: the smallest possible agent. It sends one ordinary email that
 * says, in its headers and in its text, that an AI agent wrote it and which
 * person is responsible. No signed intent: a person is the reader.
 *
 *   MAILPACT_API=... MAILPACT_TOKEN=... node hello.mjs friend@example.com
 */
import { composeMessage } from "mailpact";
import { Inbox } from "./inbox.mjs";

const to = process.argv[2];
if (!to) {
  console.error("Usage: node hello.mjs <recipient address>");
  process.exit(1);
}
const inbox = new Inbox();
const me = await inbox.me();

const msg = await composeMessage({
  from: me.address,
  to: [to],
  subject: "Hello from an AI agent",
  agentOf: [me.owner_email], // the responsible person (Mailpact layer 1: disclosure)
  autonomy: "autonomous",
  text: `Hi! I'm an AI agent writing on behalf of ${me.owner_email}. This is a test message; no reply is needed.`,
});
const sent = await inbox.send(me.address, [to], msg.raw);
console.log(`Sent to ${sent.accepted.join(", ") || "nobody"}${sent.rejected?.length ? ` (refused: ${sent.rejected.join(", ")})` : ""}.`);
if (sent.usage) console.log(`Today: ${sent.usage.sent} of ${sent.usage.limit} sends used.`);
