/**
 * `mailpact-mcp demo`: a two-minute tour of Mailpact that runs entirely on this computer.
 * No account, no network, no mail server: two pretend companies' agents exchange real
 * Mailpact messages (real signatures, real checks) in memory, and the tour shows what a
 * receiving agent does with each one.
 *
 * The one thing it pretends is the mail servers' DKIM/DMARC check, which in real life the
 * receiving mail server does and writes into an Authentication-Results header.
 */
import {
  type AuthResults,
  type Decision,
  type SigningKey,
  MemoryReplayStore,
  buildKeysFile,
  composeMessage,
  composeReply,
  createIntent,
  evaluateIncoming,
  generateSigningKey,
  parseMessage,
} from "mailpact";

type Print = (line: string) => void;

const proven = (domain: string): AuthResults => ({ dkim: [{ result: "pass", domain }], spf: "pass", dmarc: "pass" });
const notProven: AuthResults = { dkim: [], spf: "none", dmarc: "fail" };
/** What the sending mail server adds: a DKIM signature over these headers (only its d= and h= are read here). */
const viaMailServer = (m: { raw: string; dkimHeaders: string[] }, domain: string) =>
  `DKIM-Signature: v=1; a=ed25519-sha256; d=${domain}; s=demo; h=${m.dkimHeaders.join(":")}; bh=demo; b=demo\r\n${m.raw}`;

export async function runDemo(print: Print = (l) => process.stdout.write(l + "\n")): Promise<{ ok: boolean; problems: string[] }> {
  const problems: string[] = [];
  const check = (what: string, ok: boolean) => {
    print(`   ${ok ? "✓" : "✗"} ${what}`);
    if (!ok) problems.push(what);
  };
  const show = (d: Decision) => print(`   Decision: ${d.action}${d.reasons.length ? ` (${d.reasons.join("; ")})` : ""}`);

  print("Mailpact demo: two agents email each other. Everything runs on this computer; nothing is sent.\n");
  const acme = await generateSigningKey("acme-demo");
  const globex = await generateSigningKey("globex-demo");
  const acmeKeys = buildKeysFile([acme.publicJwk]);
  const globexKeys = buildKeysFile([globex.publicJwk]);
  const scheduler = "scheduler@acme.example";
  const assistant = "assistant@globex.example";
  const replayStore = new MemoryReplayStore();
  const receive = (raw: string, opts: { auth?: AuthResults; keys?: typeof acmeKeys; at?: string; allow?: string[] } = {}) =>
    evaluateIncoming(parseMessage(raw), {
      receivingAddress: opts.at ?? assistant,
      keys: opts.keys ?? acmeKeys,
      auth: opts.auth ?? proven("acme.example"),
      policy: { allow: opts.allow ?? ["schedule.*", "mailpact.*"] },
      replayStore,
      consistency: () => true,
    });
  const send = async (text: string, intent: ReturnType<typeof createIntent> | undefined, key: SigningKey = acme.signingKey, subject = "30-minute call?") => {
    const m = await composeMessage({ from: { name: "Acme Scheduler", address: scheduler }, to: [assistant], subject, agentOf: [{ name: "Dana Ruiz", address: "dana@acme.example" }], autonomy: "autonomous", text, ...(intent ? { intent, signingKey: key } : {}) });
    return { ...m, raw: viaMailServer(m, "acme.example") };
  };

  print("1. Acme's agent proposes a meeting. The email has a normal text for people and a signed, machine-readable intent for agents.");
  const slots = ["2030-01-15T15:00:00Z", "2030-01-16T18:00:00Z"];
  const propose = createIntent({ type: "schedule.propose", summary: "30-minute intro call", from: scheduler, to: [assistant], data: { duration_minutes: 30, slots }, replyTypes: ["schedule.accept", "schedule.decline"] });
  const first = await send("Hi! Dana would like a 30-minute call on Tue 15 Jan at 15:00 UTC or Wed 16 Jan at 18:00 UTC.", propose);
  print(`   Headers say an AI agent wrote it, for Dana Ruiz (Agent-of), and carry the signature (Mailpact-Signature).`);
  const d1 = await receive(first.raw);
  show(d1);
  check("Globex's agent may act on it by itself: signed, consistent, allowed and low-stakes", d1.action === "act");

  print("\n2. Globex's agent answers with a signed schedule.accept, and Acme's agent checks it.");
  const accept = createIntent({ type: "schedule.accept", summary: "Accepted: Wed 16 Jan 18:00 UTC", from: assistant, to: [scheduler], data: { slot: slots[1] }, inReplyTo: propose.id });
  const reply = await composeReply(parseMessage(first.raw), { from: assistant, agentOf: ["sam@globex.example"], autonomy: "autonomous", text: "Wed 16 Jan at 18:00 UTC works. See you then!", intent: accept, signingKey: globex.signingKey });
  const d2 = await evaluateIncoming(parseMessage(viaMailServer(reply, "globex.example")), { receivingAddress: scheduler, keys: globexKeys, auth: proven("globex.example"), policy: { allow: ["schedule.*"] }, replayStore, consistency: () => true });
  show(d2);
  check("the answer is verified, and the meeting is booked", d2.action === "act" && d2.intent?.type === "schedule.accept");

  print("\n3. Someone re-sends the very same proposal (a replay).");
  const d3 = await receive(first.raw);
  show(d3);
  check("an intent is only ever acted on once", d3.action === "treat-as-info" && d3.reasons.some((r) => r.includes("replay")));

  print("\n4. Someone changes the signed intent in a copy (moves the call to 3 a.m.).");
  const p2 = createIntent({ type: "schedule.propose", summary: "30-minute intro call", from: scheduler, to: [assistant], data: { duration_minutes: 30, slots }, replyTypes: ["schedule.accept"] });
  const fresh = await send("Hi! Would Tue 15 Jan at 15:00 UTC or Wed 16 Jan at 18:00 UTC work?", p2);
  const tampered = fresh.raw.replace(/Content-Purpose: Machine-readable\r\n(?:[^\r\n]+\r\n)*\r\n([A-Za-z0-9+/=\r\n]+?)\r\n--/, (all, b64: string) =>
    all.replace(b64, Buffer.from(Buffer.from(b64.replace(/\r\n/g, ""), "base64").toString().replace("15:00", "03:00")).toString("base64").replace(/.{76}/g, "$&\r\n")),
  );
  const d4 = await receive(tampered);
  show(d4);
  check("the signature no longer matches, so it is only read as information", d4.action === "treat-as-info" && d4.reading?.signature?.status === "invalid" && d4.reasons.length === 1);

  print("\n5. A genuine, signed request that involves money.");
  const pay = createIntent({ type: "schedule.propose", summary: "Book the call and pay the deposit", from: scheduler, to: [assistant], data: { slots: [slots[0]], invoice: "2231", amount: "120.00", currency: "USD" } });
  const d5 = await receive((await send("Please book Tue 15 Jan at 15:00 UTC and pay the USD 120 deposit (invoice 2231).", pay, acme.signingKey, "Deposit")).raw);
  show(d5);
  check("anything about money waits for a person, however genuine it looks", d5.action === "ask-human");

  print("\n6. A plain email says STOP, but the sender can't be proven (it may be forged to cut someone off).");
  const stopRaw = "From: Pat <pat@people.example>\r\nTo: scheduler@acme.example\r\nSubject: Re: hello\r\nDate: Tue, 08 Dec 2026 10:00:00 +0000\r\nMessage-ID: <stop1@people.example>\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nSTOP\r\n";
  const d6 = await receive(stopRaw, { auth: notProven, at: scheduler });
  show(d6);
  check("an unproven STOP goes to the agent's person instead of silently cutting Pat off", d6.action === "ask-human" && d6.effectiveType === "mailpact.stop");
  const d7 = await receive(stopRaw.replace("stop1@", "stop2@"), { auth: proven("people.example"), at: scheduler });
  print("   The same STOP, when Pat's mail provider proves it came from Pat:");
  show(d7);
  check("a proven STOP is honoured at once", d7.action === "stop");

  print(problems.length ? `\n${problems.length} step(s) did not go as expected.` : "\nThat's Mailpact: ordinary email that people can read and agents can trust.\nNext: https://github.com/rektyrekt/mailpact#readme");
  return { ok: problems.length === 0, problems };
}
