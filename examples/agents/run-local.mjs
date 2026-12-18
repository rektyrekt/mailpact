#!/usr/bin/env node
/**
 * Runs the example agents for real against a local, in-memory mail service: the scheduler
 * proposes a meeting with a signed intent, the assistant checks it and accepts by itself,
 * and the scheduler checks the signed answer. Then two things that must NOT work: a copy
 * of the proposal with the intent changed, and a request to pay an invoice.
 *
 *   node run-local.mjs        (after building lib/typescript and `npm install` here)
 *
 * Exits with an error if any step doesn't turn out the way the spec says. CI runs this.
 */
import { composeMessage, createIntent, evaluateIncoming, MemoryReplayStore, parseMessage } from "mailpact";
import { answerNewMail } from "./assistant.mjs";
import { Inbox } from "./inbox.mjs";
import { startLocalService } from "./local-service.mjs";
import { loadOrMakeKey, propose } from "./scheduler.mjs";

const service = await startLocalService();
const problems = [];
const expect = (what, ok) => {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) problems.push(what);
};

try {
  const scheduler = new Inbox({ api: service.api, token: service.addInbox("scheduler", "dana@people.test") });
  const assistant = new Inbox({ api: service.api, token: service.addInbox("assistant", "sam@people.test") });
  const s = await loadOrMakeKey();
  const a = await loadOrMakeKey();
  service.publishKey(s.publicJwk);
  service.publishKey(a.publicJwk);

  console.log("1. The scheduler proposes two times, with a signed intent.");
  const day = (n, h) => new Date(Date.UTC(2030, 0, 1 + n, h)).toISOString().replace(".000Z", "Z");
  const slots = [day(2, 15), day(3, 18)];
  const sent = await propose(scheduler, "assistant@agents.test", slots, s.signingKey);
  expect("the proposal was delivered", sent.accepted.length === 1);

  console.log("2. The assistant reads it, runs the four checks, and answers by itself.");
  const out1 = await answerNewMail(assistant, { signingKey: a.signingKey, busy: [slots[0]], log: (l) => console.log(`   ${l}`) });
  expect("the assistant acted on the verified proposal", out1[0]?.action === "act" && out1[0]?.replied);

  console.log("3. The scheduler checks the signed answer.");
  const [reply] = await scheduler.list({ unseen: true });
  const msg = parseMessage(await scheduler.raw(reply.id));
  const me = await scheduler.me();
  const d = await evaluateIncoming(msg, {
    receivingAddress: me.address,
    keysForDomain: (domain) => scheduler.keysFor(domain),
    auth: { trustedAuthservId: me.authserv_id },
    policy: { allow: ["schedule.*"] },
    replayStore: new MemoryReplayStore(),
    consistency: () => true,
  });
  expect(`the answer is a verified schedule.accept for the free slot (${slots[1]})`, d.intent?.type === "schedule.accept" && d.intent?.data?.slot === slots[1]);

  console.log("4. Someone changes the signed intent in a copy of the proposal (one time is moved to 3 a.m.).");
  const intent = createIntent({ type: "schedule.propose", summary: "30-minute call", from: "scheduler@agents.test", to: ["assistant@agents.test"], data: { duration_minutes: 30, slots }, replyTypes: ["schedule.accept"] });
  const good = await composeMessage({ from: "scheduler@agents.test", to: ["assistant@agents.test"], subject: "30-minute call?", agentOf: ["dana@people.test"], autonomy: "autonomous", text: `Would ${slots.join(" or ")} work?`, intent, signingKey: s.signingKey });
  const tampered = good.raw.replace(/Content-Purpose: Machine-readable\r\n(?:[^\r\n]+\r\n)*\r\n([A-Za-z0-9+/=\r\n]+?)\r\n--/, (all, b64) =>
    all.replace(b64, Buffer.from(Buffer.from(b64.replace(/\r\n/g, ""), "base64").toString().replace(slots[0], day(2, 3))).toString("base64").replace(/.{76}/g, "$&\r\n")),
  );
  await scheduler.send("scheduler@agents.test", ["assistant@agents.test"], tampered);
  const out2 = await answerNewMail(assistant, { signingKey: a.signingKey, log: (l) => console.log(`   ${l}`) });
  expect("the changed copy is only read as information, not acted on", out2[0]?.action === "treat-as-info" && !out2[0]?.replied);

  console.log("5. A signed, genuine request to pay an invoice.");
  const pay = createIntent({ type: "schedule.propose", summary: "Book a call and pay the invoice", from: "scheduler@agents.test", to: ["assistant@agents.test"], data: { slots: [day(5, 15)], invoice: "2231", amount: "120.00" } });
  const payMsg = await composeMessage({ from: "scheduler@agents.test", to: ["assistant@agents.test"], subject: "Invoice 2231", agentOf: ["dana@people.test"], autonomy: "autonomous", text: `Book ${new Date(day(5, 15)).toUTCString().replace(":00 GMT", " UTC")} and pay invoice 2231.`, intent: pay, signingKey: s.signingKey });
  await scheduler.send("scheduler@agents.test", ["assistant@agents.test"], payMsg.raw);
  const out3 = await answerNewMail(assistant, { signingKey: a.signingKey, log: (l) => console.log(`   ${l}`) });
  expect("anything about money waits for a person", out3[0]?.action === "ask-human" && !out3[0]?.replied);
} finally {
  await service.close();
}

if (problems.length) {
  console.error(`\n${problems.length} step(s) did not go as the spec says.`);
  process.exit(1);
}
console.log("\nAll steps went as the Mailpact spec says.");
