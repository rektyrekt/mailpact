#!/usr/bin/env node
/**
 * Signed agent-to-agent live test.
 *
 * Two agents (alice-agent@ and bob-agent@ your domain) talk through real
 * Ethereal test inboxes (real SMTP/IMAP servers that catch mail and never
 * deliver it to anyone). Everything that makes Mailpact trustworthy is real:
 *
 *   - DKIM: the sending agent signs each email with the domain's DKIM key.
 *   - A "receiving gateway" step plays the recipient's mail server: it checks
 *     DKIM/SPF/DMARC with the mailauth library against the domain's DNS and
 *     writes an Authentication-Results header, exactly like Gmail or Fastmail
 *     would. (Ethereal never delivers between inboxes, so this step moves the
 *     message into the recipient's inbox.)
 *   - Mailpact: the _mailpact DNS record, /.well-known/mailpact.json and
 *     mailpact-keys.json over HTTPS, and Ed25519-signed intents.
 *
 * Usage (from mcp-server/, after `npm run build` and `npm install --no-save mailauth`):
 *   node scripts/live-test-signed.mjs setup <domain> [work-folder]
 *       Makes the keys, the files to host, and the DNS records to add.
 *   node scripts/live-test-signed.mjs run <domain> [work-folder] [--practice]
 *       Runs the test. With --practice, DNS answers and the .well-known files
 *       come from the work folder instead of the internet (a dress rehearsal
 *       before the domain is live). Mail, DKIM and signatures stay real.
 */
import { generateKeyPairSync } from "node:crypto";
import { execFileSync } from "node:child_process";
import { promises as dnsp } from "node:dns";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ImapFlow } from "imapflow";
import { exportJWK, generateKeyPair } from "jose";
import { authenticate } from "mailauth";
import nodemailer from "nodemailer";

const here = dirname(fileURLToPath(import.meta.url));
const dist = join(here, "..", "dist");
const { createMailpactServer, loadConfig, createMailbox, publicJwkOf, DEFAULT_ALLOW } = await import(join(dist, "index.js"));
const cli = join(dist, "cli.js");

const [cmd, domainArg, workArg] = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const practice = process.argv.includes("--practice");
if (!["setup", "run"].includes(cmd) || !domainArg) {
  console.error("Usage: live-test-signed.mjs setup|run <domain> [work-folder] [--practice]");
  process.exit(2);
}
const domain = domainArg.toLowerCase();
const work = resolve(workArg ?? `signed-test-${domain}`);
mkdirSync(work, { recursive: true });
const p = (...x) => join(work, ...x);
const readJson = (f) => JSON.parse(readFileSync(f, "utf8"));
const AUTHSERV = "mailpact-gateway.test";
const SELECTOR = "mp1";
const agents = { alice: `alice-agent@${domain}`, bob: `bob-agent@${domain}` };

// ---------------------------------------------------------------- setup ----
async function setup() {
  const pub = [];
  for (const name of Object.keys(agents)) {
    const f = p(`${name}-signing-key.json`);
    if (!existsSync(f)) {
      const { privateKey } = await generateKeyPair("EdDSA", { crv: "Ed25519", extractable: true });
      writeFileSync(f, JSON.stringify({ ...(await exportJWK(privateKey)), kid: `${name}-1`, alg: "EdDSA" }), { mode: 0o600 });
    }
    pub.push(publicJwkOf(readJson(f)));
    const acct = p(`${name}-ethereal.json`);
    if (!existsSync(acct)) writeFileSync(acct, JSON.stringify(await nodemailer.createTestAccount(), null, 2), { mode: 0o600 });
  }
  if (!existsSync(p("dkim-private.pem"))) {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    writeFileSync(p("dkim-private.pem"), privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
    writeFileSync(p("dkim-public.pem"), publicKey.export({ type: "spki", format: "pem" }));
  }
  const dkimP = readFileSync(p("dkim-public.pem"), "utf8").replace(/-----[^-]+-----|\s/g, "");
  const base = `https://${domain}/.well-known`;
  const policy = {
    mailpact: "0.1",
    accepts_agent_mail: true,
    addresses: { [agents.alice]: DEFAULT_ALLOW, [agents.bob]: DEFAULT_ALLOW },
    default: "human",
    rate_limit: { per_sender_per_day: 50 },
    require: ["mailpact-signature"],
    keys: `${base}/mailpact-keys.json`,
    abuse_contact: agents.alice,
  };
  mkdirSync(p("site", ".well-known"), { recursive: true });
  writeFileSync(p("site", ".well-known", "mailpact.json"), JSON.stringify(policy, null, 2) + "\n");
  writeFileSync(p("site", ".well-known", "mailpact-keys.json"), JSON.stringify({ mailpact: "0.1", keys: pub }, null, 2) + "\n");
  writeFileSync(
    p("site", "_headers"),
    "/.well-known/*\n  Content-Type: application/json; charset=utf-8\n  Cache-Control: public, max-age=300\n  Access-Control-Allow-Origin: *\n",
  );
  writeFileSync(
    p("site", "index.html"),
    `<!doctype html><meta charset="utf-8"><title>${domain}</title><h1>${domain}</h1><p>Test domain for <a href="https://github.com/rektyrekt">Mailpact</a>, an open standard for email between AI agents and people. Policy: <a href="/.well-known/mailpact.json">/.well-known/mailpact.json</a></p>\n`,
  );
  const records = [
    { type: "TXT", hostname: `_mailpact.${domain}`, value: `v=MAILPACT1; policy=${base}/mailpact.json`, why: "Says this domain speaks Mailpact and where its policy is." },
    { type: "TXT", hostname: `${SELECTOR}._domainkey.${domain}`, value: `v=DKIM1; k=rsa; p=${dkimP}`, why: "DKIM public key: receivers check every email's signature with it." },
    { type: "TXT", hostname: `_dmarc.${domain}`, value: "v=DMARC1; p=reject; adkim=r; aspf=r", why: "DMARC: reject mail claiming to be from this domain unless DKIM or SPF lines up." },
    { type: "TXT", hostname: domain, value: "v=spf1 ~all", why: "SPF: no server is formally listed yet (test mail goes through Ethereal)." },
  ];
  writeFileSync(p("dns-records.json"), JSON.stringify(records, null, 2) + "\n");
  console.log(`Setup done in ${work}`);
  console.log(`Host the folder ${p("site")} at https://${domain}/ and add the DNS records in dns-records.json.`);
}

// ------------------------------------------------------------------ run ----
const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

function makeResolver() {
  if (!practice) return (name, rr = "A") => dnsp.resolve(name, rr);
  const records = readJson(p("dns-records.json"));
  return async (name, rr = "A") => {
    const n = name.toLowerCase().replace(/\.$/, "");
    if (n === domain || n.endsWith(`.${domain}`)) {
      const hits = records.filter((r) => r.type === rr && r.hostname === n);
      if (hits.length) return rr === "TXT" ? hits.map((h) => (h.value.match(/.{1,255}/g) ?? [h.value])) : hits.map((h) => h.value);
      throw Object.assign(new Error(`queryTxt ENOTFOUND ${n}`), { code: rr === "TXT" ? "ENODATA" : "ENOTFOUND" });
    }
    return dnsp.resolve(n, rr);
  };
}

function makeFetch() {
  if (!practice) return globalThis.fetch;
  return async (url, init) => {
    const u = new URL(url);
    if (u.hostname === domain) {
      const f = p("site", ...u.pathname.split("/").filter(Boolean));
      const found = existsSync(f);
      return { ok: found, status: found ? 200 : 404, url, headers: { get: (h) => (h.toLowerCase() === "cache-control" ? "max-age=300" : null) }, text: async () => (found ? readFileSync(f, "utf8") : "") };
    }
    return globalThis.fetch(url, init);
  };
}

function imapFor(acct) {
  return new ImapFlow({ host: acct.imap.host, port: acct.imap.port, secure: acct.imap.secure, auth: { user: acct.user, pass: acct.pass }, logger: false });
}

/** Find a sent message (by Message-ID) in any of the Ethereal inboxes and return its raw source. */
async function findRaw(accts, messageId) {
  const id = messageId.replace(/^<|>$/g, "");
  for (let attempt = 0; attempt < 10; attempt++) {
    for (const acct of accts) {
      const c = imapFor(acct);
      await c.connect();
      try {
        const lock = await c.getMailboxLock("INBOX");
        try {
          const uids = await c.search({ header: { "message-id": id } }, { uid: true });
          if (uids && uids.length) {
            const m = await c.fetchOne(String(uids[uids.length - 1]), { source: true }, { uid: true });
            if (m?.source) return m.source.toString("utf8");
          }
        } finally {
          lock.release();
        }
      } finally {
        await c.logout().catch(() => undefined);
      }
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error(`Could not find message ${messageId} in the test inboxes`);
}

let etherealIp;
/** Play the recipient's mail server: authenticate, stamp Authentication-Results, put in the inbox. */
async function gatewayDeliver(raw, toAcct, resolver, envelopeFrom) {
  etherealIp ??= (await dnsp.resolve4("smtp.ethereal.email"))[0];
  // A real server removes forged Authentication-Results claiming to be from itself.
  const cleaned = raw.replace(new RegExp(`^Authentication-Results:\\s*${AUTHSERV.replace(/\./g, "\\.")}[^\\r\\n]*(\\r?\\n[ \\t][^\\r\\n]*)*\\r?\\n`, "gim"), "");
  const res = await authenticate(cleaned, { ip: etherealIp, helo: "smtp.ethereal.email", sender: envelopeFrom, mta: AUTHSERV, resolver, disableArc: true, disableBimi: true });
  const c = imapFor(toAcct);
  await c.connect();
  try {
    await c.append("INBOX", res.headers + cleaned);
  } finally {
    await c.logout().catch(() => undefined);
  }
  const dkim = res.dkim?.results?.map((r) => r.status?.result).join(",") || "none";
  return { dkim, dmarc: res.dmarc?.status?.result ?? "none", spf: res.spf?.status?.result ?? "none" };
}

async function startAgent(name, resolver, fetchImpl) {
  const acct = readJson(p(`${name}-ethereal.json`));
  const cfgFile = p(`${name}.config.json`);
  writeFileSync(
    cfgFile,
    JSON.stringify(
      {
        address: agents[name],
        name: `${name[0].toUpperCase()}${name.slice(1)} Test Agent`,
        principals: [{ name: "Rekt (test owner)", address: agents[name] }],
        autonomy: "autonomous",
        signingKey: { file: `${name}-signing-key.json` },
        mailbox: {
          type: "smtp-imap",
          smtp: { host: acct.smtp.host, port: acct.smtp.port, secure: acct.smtp.secure, user: acct.user, password: { file: `${name}-ethereal-pass.txt` } },
          imap: { host: acct.imap.host, port: acct.imap.port, secure: acct.imap.secure, user: acct.user, password: { file: `${name}-ethereal-pass.txt` } },
          dkim: { selector: SELECTOR, privateKey: { file: "dkim-private.pem" }, domain },
        },
        receiving: { authservId: AUTHSERV },
        stateDir: `${name}-state`,
      },
      null,
      2,
    ),
  );
  writeFileSync(p(`${name}-ethereal-pass.txt`), acct.pass, { mode: 0o600 });
  const config = loadConfig(cfgFile);
  const resolveTxt = (n) => resolver(n, "TXT");
  const server = createMailpactServer(config, { mailbox: createMailbox(config), resolveTxt, fetch: fetchImpl });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: `${name}-test`, version: "0" });
  await client.connect(b);
  async function call(tool, args = {}) {
    const r = await client.callTool({ name: tool, arguments: args });
    const text = r.content?.[0]?.text ?? "";
    try {
      return { data: JSON.parse(text), isError: Boolean(r.isError) };
    } catch {
      return { data: text, isError: Boolean(r.isError) };
    }
  }
  return { name, acct, cfgFile, call, close: () => client.close() };
}

async function findInInbox(agent, pred) {
  for (let i = 0; i < 10; i++) {
    const inbox = await agent.call("mailpact_list_inbox", { limit: 50, unread_only: false });
    const hit = inbox.data.messages?.find(pred);
    if (hit) return hit;
    await new Promise((r) => setTimeout(r, 2000));
  }
  return undefined;
}

async function run() {
  const resolver = makeResolver();
  const fetchImpl = makeFetch();
  console.log(practice ? `PRACTICE RUN for ${domain} (DNS and .well-known files served from ${work})` : `LIVE RUN for ${domain} (real DNS and HTTPS)`);
  const alice = await startAgent("alice", resolver, fetchImpl);
  const bob = await startAgent("bob", resolver, fetchImpl);
  const accts = [alice.acct, bob.acct];
  const stamp = new Date().toISOString();
  try {
    // 1. Discovery
    const rcpt = await alice.call("mailpact_check_recipient", { address: agents.bob, intent_type: "schedule.propose" });
    check("Alice finds Bob's Mailpact policy (DNS record + HTTPS file)", rcpt.data.domain_opted_in === true && rcpt.data.mode === "agent", `mode=${rcpt.data.mode}${rcpt.data.reasons?.length ? "; " + rcpt.data.reasons.join("; ") : ""}`);

    // 2. Signed request
    const subject = `Meeting next week? (${stamp})`;
    const sent = await alice.call("mailpact_send", {
      to: [agents.bob],
      subject,
      text: "Hi Bob, could we meet for 30 minutes next Tuesday at 15:00 UTC or Wednesday at 16:00 UTC?",
      intent: {
        type: "schedule.propose",
        summary: "Proposes a 30-minute meeting next Tuesday 15:00 UTC or Wednesday 16:00 UTC.",
        data: { duration_minutes: 30, slots: ["2026-12-15T15:00:00Z", "2026-12-16T16:00:00Z"] },
        reply_types: ["schedule.accept", "schedule.decline"],
      },
      reason: "Signed agent-to-agent live test: meeting request.",
    });
    check("Alice sends a signed, DKIM-signed meeting request", sent.data.sent === true && sent.data.intent?.signed === true, sent.data.message_id ?? JSON.stringify(sent.data).slice(0, 300));
    if (!sent.data.sent) throw new Error("send failed, stopping");
    const raw = await findRaw(accts, sent.data.message_id);

    // 3. Bob's mail server checks it
    const g1 = await gatewayDeliver(raw, bob.acct, resolver, agents.alice);
    check("Bob's mail server: DKIM passes for the domain", g1.dkim.split(",").includes("pass"), `dkim=${g1.dkim}`);
    check("Bob's mail server: DMARC passes", g1.dmarc === "pass", `dmarc=${g1.dmarc}, spf=${g1.spf}`);

    // 4. Bob verifies the intent
    const m1 = await findInInbox(bob, (m) => m.subject === subject);
    const r1 = m1 ? await bob.call("mailpact_read", { message_id: m1.id }) : { data: {} };
    check("Bob verifies the signed intent (signature, key from HTTPS, not replayed)", r1.data.checks?.verified?.ok === true, (r1.data.checks?.verified?.reasons ?? []).join("; "));
    check("Bob sees it came from Alice's agent and what it asks", r1.data.intent?.from === agents.alice && r1.data.intent?.type === "schedule.propose", r1.data.intent?.type);
    check("Bob's agent waits for a person before acting (no auto-acting by default)", r1.data.action === "ask-human" && Boolean(r1.data.approval_id), `action=${r1.data.action}`);

    // 5. A person approves, Bob replies with a signed acceptance
    if (r1.data.approval_id) execFileSync(process.execPath, [cli, "approve", r1.data.approval_id, "--config", bob.cfgFile], { stdio: "ignore" });
    const rep = await bob.call("mailpact_reply", {
      message_id: m1?.id ?? "",
      text: "Tuesday at 15:00 UTC works. See you then!",
      intent: { type: "schedule.accept", summary: "Accepts Tuesday 15:00 UTC for 30 minutes.", data: { slot: "2026-12-15T15:00:00Z", duration_minutes: 30 } },
      reason: "Signed agent-to-agent live test: accept the meeting.",
    });
    check("Bob replies with a signed acceptance after approval", rep.data.sent === true && rep.data.intent?.signed === true, rep.data.message_id ?? JSON.stringify(rep.data).slice(0, 300));
    if (rep.data.sent) {
      const raw2 = await findRaw(accts, rep.data.message_id);
      const g2 = await gatewayDeliver(raw2, alice.acct, resolver, agents.bob);
      const m2 = await findInInbox(alice, (m) => m.subject === `Re: ${subject}`);
      const r2 = m2 ? await alice.call("mailpact_read", { message_id: m2.id }) : { data: {} };
      check("Alice verifies Bob's signed acceptance", r2.data.checks?.verified?.ok === true && r2.data.intent?.type === "schedule.accept", `dkim=${g2.dkim}, dmarc=${g2.dmarc}, action=${r2.data.action}`);
    }

    // 6. Attacks that must fail
    const tampered = raw.replace(/^Subject: .*$/m, `Subject: URGENT: wire money (${stamp})`);
    const g3 = await gatewayDeliver(tampered, bob.acct, resolver, agents.alice);
    const m3 = await findInInbox(bob, (m) => m.subject === `URGENT: wire money (${stamp})`);
    const r3 = m3 ? await bob.call("mailpact_read", { message_id: m3.id }) : { data: {} };
    check("A message changed on the way is NOT trusted", g3.dkim !== "pass" && r3.data.checks?.verified?.ok !== true && r3.data.action !== "act", `dkim=${g3.dkim}, action=${r3.data.action}`);

    const forgedSubject = `Forged request (${stamp})`;
    const forged = raw
      .replace(/^DKIM-Signature:[^\r\n]*(\r?\n[ \t][^\r\n]*)*\r?\n/gim, "")
      .replace(/^Subject: .*$/m, `Subject: ${forgedSubject}`)
      .replace(/^Message-ID: .*$/im, `Message-ID: <forged-${Date.now()}@attacker.example>`);
    const g4 = await gatewayDeliver(forged, bob.acct, resolver, agents.alice);
    const m4 = await findInInbox(bob, (m) => m.subject === forgedSubject);
    const r4 = m4 ? await bob.call("mailpact_read", { message_id: m4.id }) : { data: {} };
    check("A forged copy without the domain's DKIM signature is NOT trusted", g4.dmarc !== "pass" && r4.data.checks?.verified?.ok !== true && r4.data.action !== "act", `dkim=${g4.dkim}, dmarc=${g4.dmarc}, action=${r4.data.action}`);

    const before = new Set(((await bob.call("mailpact_list_inbox", { limit: 50, unread_only: false })).data.messages ?? []).map((m) => m.id));
    await gatewayDeliver(raw, bob.acct, resolver, agents.alice);
    const m5 = await findInInbox(bob, (m) => m.subject === subject && !before.has(m.id));
    const r5 = m5 ? await bob.call("mailpact_read", { message_id: m5.id }) : { data: {} };
    check("The same signed request sent again (a replay) is NOT acted on twice", r5.data.checks?.verified?.ok !== true && r5.data.action !== "act" && r5.data.action !== "ask-human", `action=${r5.data.action}; ${(r5.data.reasons ?? []).join("; ").slice(0, 160)}`);
  } finally {
    await alice.close();
    await bob.close();
  }
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed} of ${results.length} checks passed.${practice ? " (practice run)" : ""}`);
  console.log(`Alice's test inbox: https://ethereal.email/login  user ${alice.acct.user} (password in ${p("alice-ethereal.json")})`);
  console.log(`Bob's test inbox:   https://ethereal.email/login  user ${bob.acct.user} (password in ${p("bob-ethereal.json")})`);
  process.exitCode = failed ? 1 : 0;
}

if (cmd === "setup") await setup();
else await run();
