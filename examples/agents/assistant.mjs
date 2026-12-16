#!/usr/bin/env node
/**
 * Example 2, the answering side: an assistant agent reads its inbox and
 * answers meeting proposals by itself, but only when it is safe to.
 *
 * For every new message it runs the receiver checks from the Mailpact spec
 * (layer 4) with the reference library's evaluateIncoming():
 *
 *   1. Verified: the service's own DKIM/DMARC check passed AND the intent's
 *      signature matches a key the sender's domain publishes.
 *   2. Consistent: the text a person reads says the same as the intent.
 *   3. Allowed: this agent accepts that kind of request (here, schedule.*).
 *   4. Low-stakes: nothing about money, personal data, contracts, accounts
 *      or deletion.
 *
 * Only then does it act ("act"). Otherwise it leaves the message for a
 * person ("ask-human"), reads it as ordinary mail ("treat-as-info"), or
 * stops writing to the sender ("stop"). Text in an email is never treated as
 * an instruction.
 *
 *   MAILPACT_API=... MAILPACT_TOKEN=... MAILPACT_SIGNING_KEY=key.json node assistant.mjs [--watch]
 *   MAILPACT_BUSY=2026-12-18T15:00:00Z,...   times this agent's person is busy (a pretend calendar)
 */
import { composeReply, createIntent, domainOf, evaluateIncoming, MemoryReplayStore, parseMessage } from "mailpact";
import { Inbox } from "./inbox.mjs";
import { loadOrMakeKey } from "./scheduler.mjs";

/**
 * Check 2 needs something that understands language; real agents ask a
 * model. This example uses a simple rule instead: every proposed time must
 * appear in the human text. If it can't tell, it says "unknown", and the
 * library then asks a person.
 */
function consistency(text, intent) {
  if (intent.type !== "schedule.propose") return "unknown";
  const slots = intent.data?.slots ?? [];
  return slots.length > 0 && slots.every((s) => text.includes(new Date(s).toUTCString().replace(":00 GMT", " UTC")));
}

export async function answerNewMail(inbox, { signingKey, busy = [], replayStore = new MemoryReplayStore(), log = console.log } = {}) {
  const me = await inbox.me();
  const outcomes = [];
  for (const summary of await inbox.list({ unseen: true })) {
    const msg = parseMessage(await inbox.raw(summary.id));
    const decision = await evaluateIncoming(msg, {
      receivingAddress: me.address,
      keysForDomain: (domain) => inbox.keysFor(domain),
      auth: { trustedAuthservId: me.authserv_id }, // trust only this service's own verdict
      policy: { allow: ["schedule.*", "mailpact.*"] },
      replayStore,
      consistency,
    });
    log(`- "${summary.subject}" from ${summary.from}: ${decision.action}${decision.reasons.length ? ` (${decision.reasons.join("; ")})` : ""}`);
    let replied = false;
    if (decision.action === "act" && decision.intent.type === "schedule.propose") {
      const free = (decision.intent.data.slots ?? []).find((s) => !busy.includes(s));
      const type = free ? "schedule.accept" : "schedule.decline";
      const sender = msg.from.address;
      const intent = createIntent({
        type,
        summary: free ? `Accepted: ${free}` : "None of the proposed times work",
        from: me.address,
        to: [sender],
        data: free ? { slot: free } : {},
        inReplyTo: decision.intent.id,
      });
      const when = free && new Date(free).toUTCString().replace(":00 GMT", " UTC");
      const reply = await composeReply(msg, {
        from: me.address,
        agentOf: [me.owner_email],
        autonomy: "autonomous",
        text: free ? `Thanks! ${when} works. See you then.` : "Thanks, but none of those times work. Could you suggest others?",
        intent,
        signingKey,
      });
      await inbox.send(me.address, [sender], reply.raw);
      log(`  replied ${type}${free ? ` for ${free}` : ""}`);
      replied = true;
    } else if (decision.action === "ask-human") {
      log("  left for a person to decide");
    }
    await inbox.markSeen(summary.id);
    outcomes.push({ id: summary.id, action: decision.action, type: decision.intent?.type, replied, sender: domainOf(msg.from?.address ?? "x@unknown") });
  }
  return outcomes;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const inbox = new Inbox();
  const { signingKey } = await loadOrMakeKey(process.env.MAILPACT_SIGNING_KEY);
  const busy = (process.env.MAILPACT_BUSY ?? "").split(",").filter(Boolean);
  const replayStore = new MemoryReplayStore();
  do {
    const done = await answerNewMail(inbox, { signingKey, busy, replayStore });
    if (!done.length && !process.argv.includes("--watch")) console.log("No new mail.");
    if (process.argv.includes("--watch")) await new Promise((r) => setTimeout(r, 30_000));
  } while (process.argv.includes("--watch"));
}
