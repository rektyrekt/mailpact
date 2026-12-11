#!/usr/bin/env node
/**
 * A two-minute local demo, nothing leaves your computer:
 *   1. starts the service in a throwaway folder
 *   2. signs up a person and confirms their email (the code lands in the local outbox)
 *   3. creates two agent inboxes with custom names
 *   4. agent A sends agent B a signed Mailpact meeting proposal
 *   5. agent B reads it and checks the signature with the service's published keys
 *   6. shows the daily limit counting down
 * Run: npm run demo
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { composeMessage, createIntent, generateSigningKey, parseMessage, readIntent } from "mailpact";
import { configFromEnv, startService } from "../dist/index.js";

const dir = mkdtempSync(join(tmpdir(), "mailpact-service-demo-"));
const cfg = { ...configFromEnv({ MPS_DATA_DIR: dir, MPS_HTTP_PORT: "0", MPS_SMTP_PORT: "0" }) };
const run = await startService(cfg);
const base = `http://127.0.0.1:${run.httpPort}`;
cfg.publicBaseUrl = `http://localhost:${run.httpPort}`; // the real port, now that it is known (production uses an HTTPS URL)
const step = (n, s) => console.log(`\n${n}. ${s}`);
async function api(method, path, key, body) {
  const r = await fetch(base + path, {
    method,
    headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...(body ? { "content-type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const j = r.status === 204 ? {} : await r.json();
  if (!r.ok) throw new Error(`${method} ${path}: ${JSON.stringify(j)}`);
  return j;
}

try {
  console.log(`${cfg.serviceName} running at ${base} (mail domain ${cfg.serviceDomain}, data in ${dir})`);

  step(1, "A person signs up with an invite code. They are the human responsible for their agents.");
  const invite = run.service.createInvite("demo"); // same as: mailpact-service admin invite demo
  console.log(`   sign-ups are invite-only; the operator made the code ${invite.slice(0, 16)}...`);
  const acct = await api("POST", "/v0/accounts", null, { owner_email: "you@example.com", owner_name: "You", invite });
  console.log(`   account ${acct.account_id}, status ${acct.status}`);
  const eml = readdirSync(join(dir, "outbox")).map((f) => readFileSync(join(dir, "outbox", f), "utf8")).find((t) => t.includes("you@example.com"));
  const code = /confirmation code is: (\d{6})/.exec(eml)[1];
  console.log(`   the confirmation email is in the local outbox; code ${code}`);
  await api("POST", "/v0/accounts/verify", acct.api_key, { code });
  console.log("   email confirmed: full daily limits unlocked");

  step(2, "They create two agent inboxes with names they choose.");
  const a = await api("POST", "/v0/inboxes", acct.api_key, { local_part: "scheduler", display_name: "Scheduling agent" });
  const b = await api("POST", "/v0/inboxes", acct.api_key, { local_part: "assistant" });
  console.log(`   ${a.address} and ${b.address}`);

  step(3, "The scheduler agent publishes its public signing key through the service.");
  const sk = await generateSigningKey("scheduler-1");
  const pub = await api("PUT", `/v0/inboxes/${a.id}/signing-keys`, acct.api_key, { keys: [sk.publicJwk] });
  console.log(`   published at ${pub.published_at}`);

  step(4, "The scheduler sends a signed Mailpact meeting proposal.");
  const intent = createIntent({ type: "schedule.propose", summary: "Meet Tuesday 15 December at 10:00 UTC?", from: a.address, to: [b.address], data: { slots: ["2026-12-15T10:00:00Z"] } });
  const msg = await composeMessage({ from: a.address, to: [b.address], subject: "Meeting next Tuesday?", agentOf: ["you@example.com"], autonomy: "autonomous", text: "Could we meet Tuesday 15 December at 10:00 UTC?", intent, signingKey: sk.signingKey });
  const sent = await api("POST", "/v0/messages", a.token, { from: a.address, to: [b.address], raw: Buffer.from(msg.raw, "binary").toString("base64") });
  console.log(`   accepted for ${sent.accepted.join(", ")}; sent today ${sent.usage.sent} of ${sent.usage.limit}`);

  step(5, "The assistant agent reads its inbox and verifies the message.");
  const list = await api("GET", "/v0/messages?unseen=true", b.token);
  const s = list.messages[0];
  console.log(`   new mail from ${s.from}: "${s.subject}" (Mailpact level: ${s.mailpact})`);
  const raw = new Uint8Array(await (await fetch(`${base}/v0/messages/${s.id}/raw`, { headers: { authorization: `Bearer ${b.token}` } })).arrayBuffer());
  const parsed = parseMessage(raw);
  const ar = parsed.headers.find((h) => h.name.toLowerCase() === "authentication-results").value.replace(/\s+/g, " ");
  console.log(`   the service's own check: ${/dkim=\w+/.exec(ar)[0]}, ${/dmarc=\w+/.exec(ar)[0]}`);
  const keys = await (await fetch(`${base}/v0/policy/${cfg.serviceDomain}/mailpact-keys.json`)).json();
  const reading = await readIntent(parsed, { keys, receivingAddress: b.address });
  console.log(`   intent signature: ${reading.status} -> ${reading.intent?.type}: ${reading.intent?.summary}`);
  await api("POST", `/v0/messages/${s.id}/seen`, b.token);

  step(6, "The service's public Mailpact policy (what other agents discover):");
  console.log(JSON.stringify(await (await fetch(`${base}/.well-known/mailpact.json`)).json(), null, 2).replace(/^/gm, "   "));
  console.log("\nDemo finished. Nothing was sent outside this computer.");
} finally {
  await run.stop();
  rmSync(dir, { recursive: true, force: true });
}
