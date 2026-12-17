#!/usr/bin/env node
/**
 * End-to-end test of the free deployment in Cloudflare's own runtime (workerd),
 * on this computer. No Cloudflare or Resend account is needed.
 *
 * It starts the real Worker from deploy/free/wrangler.jsonc with Wrangler,
 * and a pretend Resend (a local SMTP server) to catch outgoing mail. Then it
 * goes through what a real user would do:
 *
 *   invite-only sign-up -> confirmation code by email -> inboxes ->
 *   mail between inboxes -> mail to the outside world (DKIM-signed, checked) ->
 *   mail from the outside world (through the email() handler, like Email
 *   Routing) -> limits -> restart, to show the data is kept.
 *
 * Run: npm run test:worker
 */
import assert from "node:assert/strict";
import { generateKeyPairSync, createPublicKey } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dkimVerify } from "mailauth/lib/dkim/verify.js";
import { composeMessage, createIntent, generateSigningKey } from "mailpact";
import { SMTPServer } from "smtp-server";
import { unstable_startWorker } from "wrangler";

const DOMAIN = "carrierbots.com";
const ADMIN = "a".repeat(40);
const INBOUND = "i".repeat(40);
const RELAY_KEY = "re_test_key";
const OUTSIDE_CAP = 3;
const MAX_BYTES = 262144;

// --- A pretend Resend: a local SMTP server that checks the login and keeps every message.
const relayed = [];
const relay = new SMTPServer({
  authOptional: false,
  allowInsecureAuth: true,
  disabledCommands: ["STARTTLS"],
  logger: false,
  onAuth(auth, _s, cb) {
    cb(auth.username === "resend" && auth.password === RELAY_KEY ? null : new Error("bad login"), { user: auth.username });
  },
  onData(stream, session, cb) {
    const chunks = [];
    stream.on("data", (c) => chunks.push(c));
    stream.on("end", () => {
      relayed.push({ from: session.envelope.mailFrom.address, to: session.envelope.rcptTo.map((r) => r.address), raw: Buffer.concat(chunks) });
      cb();
    });
  },
});
await new Promise((ok) => relay.listen(0, "127.0.0.1", ok));
const relayPort = relay.server.address().port;

// The DKIM key the deploy script would make and pass as a secret.
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const dkimPem = privateKey.export({ type: "pkcs8", format: "pem" });
const dkimPublicB64 = createPublicKey(privateKey).export({ type: "spki", format: "der" }).toString("base64");

const persistTo = mkdtempSync(join(tmpdir(), "mps-worker-e2e-"));
const vars = {
  // The live deployment sends through Cloudflare (MPS_OUTBOUND=cloudflare), which
  // can't run locally; this test checks the relay path with a local SMTP server.
  MPS_OUTBOUND: "relay",
  MPS_RELAY_USER: "resend",
  // The live deployment has open sign-ups; this test checks the invite gate.
  MPS_SIGNUPS: "invite",
  MPS_RELAY_HOST: "127.0.0.1",
  MPS_RELAY_PORT: String(relayPort),
  MPS_RELAY_SECURE: "false",
  MPS_RELAY_PASSWORD: RELAY_KEY,
  MPS_ADMIN_SECRET: ADMIN,
  MPS_INBOUND_SECRET: INBOUND,
  MPS_DKIM_PRIVATE_KEY: dkimPem,
  MPS_LIMIT_OUTSIDE_SENDS_PER_DAY: String(OUTSIDE_CAP),
  // No website to check from here.
  MPS_SITE_URL: "",
};
async function start(origin) {
  const w = await unstable_startWorker({
    config: new URL("../deploy/free/wrangler.jsonc", import.meta.url).pathname,
    bindings: Object.fromEntries(Object.entries(vars).map(([k, v]) => [k, { type: "plain_text", value: v }])),
    dev: { server: { hostname: "127.0.0.1", port: 0 }, inspector: false, persist: origin ? `${persistTo}-web` : persistTo, logLevel: "warn", ...(origin ? { origin } : {}) },
  });
  await w.ready;
  return w;
}

let worker = await start();
let passed = 0;
const step = async (name, fn) => {
  await fn();
  passed++;
  console.log(`  ok  ${name}`);
};
async function api(method, path, { key, body, headers = {} } = {}) {
  const res = await worker.fetch(`http://localhost${path}`, {
    method,
    headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, json, text };
}
/** Like Cloudflare Email Routing handing a message to the Worker's email() handler. */
async function deliverFromOutside(from, to, raw) {
  const res = await worker.fetch(`http://localhost/cdn-cgi/handler/email?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`, { method: "POST", body: raw });
  return { status: res.status, text: await res.text() };
}
const codeFor = (email) => /confirmation code is: (\d{6})/.exec(relayed.filter((m) => m.to.includes(email)).at(-1)?.raw.toString() ?? "")?.[1];
const b64 = (raw) => Buffer.from(raw, "binary").toString("base64");

console.log("Free deployment, end to end in workerd:");
const owner = "owner@people.test";
let key, a, b;
try {
  await step("the service answers and is invite-only", async () => {
    const r = await api("GET", "/");
    assert.equal(r.status, 200);
    assert.equal(r.json.signups, "invite");
    assert.equal(r.json.domain, DOMAIN);
    assert.equal((await api("POST", "/v0/accounts", { body: { owner_email: owner } })).json.error.code, "invite_required");
  });

  await step("admin routes need the admin secret", async () => {
    assert.equal((await api("POST", "/v0/admin/invites", { key: "x".repeat(40), body: {} })).status, 401);
  });

  await step("sign up with an invite; the confirmation code goes out through the relay", async () => {
    const inv = await api("POST", "/v0/admin/invites", { key: ADMIN, body: { count: 1, note: "e2e" } });
    assert.equal(inv.status, 201);
    const r = await api("POST", "/v0/accounts", { body: { owner_email: owner, invite: inv.json.invites[0] } });
    assert.equal(r.status, 201, r.text);
    key = r.json.api_key;
    const code = codeFor(owner);
    assert.match(code ?? "", /^\d{6}$/, "no confirmation code reached the relay");
    assert.equal((await api("POST", "/v0/accounts/verify", { key, body: { code } })).status, 200);
  });

  await step("the DKIM key from the secret is the one published", async () => {
    const dns = await api("GET", "/v0/admin/dns", { key: ADMIN });
    const dkim = dns.json.records.find((r) => r.name.startsWith("mps1._domainkey"));
    assert.ok(dkim?.value.includes(dkimPublicB64), "published DKIM key differs from MPS_DKIM_PRIVATE_KEY");
  });

  await step("create two inboxes with chosen names", async () => {
    a = (await api("POST", "/v0/inboxes", { key, body: { local_part: "scheduler" } })).json;
    b = (await api("POST", "/v0/inboxes", { key, body: { local_part: "assistant" } })).json;
    assert.equal(a.address, `scheduler@${DOMAIN}`);
    assert.equal(b.address, `assistant@${DOMAIN}`);
  });

  await step("signed Mailpact mail between two inboxes arrives, nothing leaves", async () => {
    const before = relayed.length;
    const sk = await generateSigningKey("e2e-1");
    await api("PUT", `/v0/inboxes/${a.id}/signing-keys`, { key, body: { keys: [sk.publicJwk] } });
    const intent = createIntent({ type: "schedule.propose", summary: "Meet Tuesday at 10:00 UTC?", from: a.address, to: [b.address], data: { slots: ["2026-12-22T10:00:00Z"] } });
    const m = await composeMessage({ from: a.address, to: [b.address], subject: "Meeting", agentOf: [owner], autonomy: "autonomous", text: "Can we meet Tuesday?", intent, signingKey: sk.signingKey, date: new Date() });
    const s = await api("POST", "/v0/messages", { key: a.token, body: { from: a.address, to: [b.address], raw: b64(m.raw) } });
    assert.equal(s.status, 200, s.text);
    const list = await api("GET", "/v0/messages", { key: b.token });
    assert.ok(list.text.includes("Meeting"), list.text);
    assert.equal(relayed.length, before, "local mail should not go through the relay");
  });

  await step("mail to an outside address goes through the relay with a valid DKIM signature", async () => {
    const m = await composeMessage({ from: a.address, to: ["friend@gmail.test"], subject: "Hello outside", agentOf: [owner], autonomy: "autonomous", text: "Hi from an agent.", date: new Date() });
    const s = await api("POST", "/v0/messages", { key: a.token, body: { from: a.address, to: ["friend@gmail.test"], raw: b64(m.raw) } });
    assert.equal(s.status, 200, s.text);
    const got = relayed.at(-1);
    assert.deepEqual(got.to, ["friend@gmail.test"]);
    const res = await dkimVerify(got.raw, {
      resolver: async (name, rr) => {
        if (rr === "TXT" && name === `mps1._domainkey.${DOMAIN}`) return [[`v=DKIM1; k=rsa; p=${dkimPublicB64}`]];
        throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
      },
    });
    const ours = res.results.find((r) => r.signingDomain === DOMAIN);
    assert.equal(ours?.status?.result, "pass", JSON.stringify(res.results.map((r) => r.status)));
  });

  await step(`the service-wide cap on outside mail (${OUTSIDE_CAP}/day here) holds`, async () => {
    let last;
    for (let i = 0; i < OUTSIDE_CAP + 1; i++) {
      const m = await composeMessage({ from: a.address, to: [`p${i}@gmail.test`], subject: `n${i}`, agentOf: [owner], autonomy: "autonomous", text: "x", date: new Date() });
      last = await api("POST", "/v0/messages", { key: a.token, body: { from: a.address, to: [`p${i}@gmail.test`], raw: b64(m.raw) } });
    }
    assert.equal(last.status, 429);
    assert.equal(last.json.error.code, "service_daily_limit");
  });

  await step("mail from the outside world arrives through the email() handler", async () => {
    const raw = `Received: from mail.people.test (mail.people.test [192.0.2.10])\r\n\tby mx.cloudflare.net\r\nFrom: Friend <friend@people.test>\r\nTo: ${b.address}\r\nSubject: Hello agent\r\nDate: ${new Date().toUTCString()}\r\nMessage-ID: <e2e-${Date.now()}@people.test>\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nHi there!\r\n`;
    const r = await deliverFromOutside("friend@people.test", b.address, raw);
    assert.ok(r.status < 300, `${r.status} ${r.text}`);
    const list = await api("GET", "/v0/messages", { key: b.token });
    assert.ok(list.text.includes("Hello agent"), list.text);
  });

  await step("mail to an unknown address, or too big, is refused", async () => {
    const mk = (to, body) => `From: x@people.test\r\nTo: ${to}\r\nSubject: s\r\nDate: ${new Date().toUTCString()}\r\nMessage-ID: <r${Math.random()}@people.test>\r\n\r\n${body}\r\n`;
    const unknown = await deliverFromOutside("x@people.test", `nobody@${DOMAIN}`, mk(`nobody@${DOMAIN}`, "hi"));
    assert.ok(unknown.status >= 400 || /reject/i.test(unknown.text), `${unknown.status} ${unknown.text}`);
    const big = await deliverFromOutside("x@people.test", b.address, mk(b.address, "y".repeat(MAX_BYTES + 10)));
    assert.ok(big.status >= 400 || /reject|large/i.test(big.text), `${big.status} ${big.text}`);
  });

  await step("the cron runs the status checks; the status page shows them", async () => {
    const cron = await worker.fetch("http://localhost/cdn-cgi/handler/scheduled?cron=*/5+*+*+*+*");
    assert.equal(cron.status, 200, await cron.text());
    const j = (await api("GET", "/status.json")).json;
    assert.equal(j.components.find((c) => c.id === "api").status, "operational", JSON.stringify(j));
    // (The status.carrierbots.com host itself is covered by the unit tests: the local runtime can't fake host names.)
    const page = await api("GET", "/status");
    assert.equal(page.status, 200, page.text);
    assert.ok(page.text.includes("System status"));
    const usage = await api("GET", "/v0/admin/usage", { key: ADMIN });
    assert.equal(usage.status, 200, usage.text);
    assert.equal(usage.json.accounts.total, 1);
  });

  await step("an agent can set a webhook (public https addresses only)", async () => {
    const bad = await api("PUT", "/v0/me/webhook", { key: b.token, body: { url: "https://127.0.0.1/hook" } });
    assert.equal(bad.status, 400, bad.text);
    const own = await api("PUT", "/v0/me/webhook", { key: b.token, body: { url: `https://api.${DOMAIN}/x` } });
    assert.equal(own.status, 400, own.text);
    assert.deepEqual((await api("GET", "/v0/me/webhook", { key: b.token })).json, { webhook: null });
  });

  await step("after a restart, accounts and mail are still there", async () => {
    await worker.dispose();
    worker = await start();
    const list = await api("GET", "/v0/messages", { key: b.token });
    assert.equal(list.status, 200, list.text);
    assert.ok(list.text.includes("Hello agent"));
  });
  await step("the web inbox is served on its own address, with a strict policy, and nowhere else", async () => {
    // Wrangler's local server rewrites request URLs to its own address unless told which host it plays.
    const api = worker;
    worker = await start({ hostname: "app.carrierbots.com", secure: true });
    const page = await worker.fetch("https://app.carrierbots.com/inbox");
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-security-policy") ?? "", /script-src 'self'/);
    assert.match(await page.text(), /CarrierBots/);
    const font = await worker.fetch("https://app.carrierbots.com/inbox/figtree.woff2");
    assert.equal(font.headers.get("content-type"), "font/woff2");
    assert.ok((await font.arrayBuffer()).byteLength > 10000);
    assert.equal((await worker.fetch("https://app.carrierbots.com/v0/account")).status, 404);
    const me = await worker.fetch("https://app.carrierbots.com/web/me");
    assert.equal(me.status, 401);
    await worker.dispose();
    worker = api;
    assert.equal((await worker.fetch("http://localhost/inbox")).status, 404);
  });

  console.log(`\nAll ${passed} steps passed.`);
} catch (e) {
  console.error(`\nFAILED after ${passed} steps:`, e.message);
  process.exitCode = 1;
} finally {
  await worker.dispose().catch(() => {});
  relay.close();
  rmSync(persistTo, { recursive: true, force: true });
  rmSync(`${persistTo}-web`, { recursive: true, force: true });
}
