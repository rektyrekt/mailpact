#!/usr/bin/env node
/**
 * How much computing time ("CPU time") each kind of request takes.
 *
 * Why: Cloudflare's free plan gives a Worker 10 ms of CPU time per request.
 * Its docs say Durable Objects get 30 s, but also that they follow the
 * Worker plan's limits, so we aim for the stricter 10 ms. Waiting on the
 * network or the database does not count, only time spent computing.
 *
 * This runs the same code the Worker runs (the API handler and the service)
 * on Node, in memory, and measures each request with process.cpuUsage().
 * Node and Cloudflare both use V8, so the numbers are close; Cloudflare's
 * machines are usually a little faster than a laptop.
 *
 * Run: npm run build && npm run cpu-budget
 * Options: --json (machine-readable), --strict (exit 1 if a request that
 * happens every day is over budget).
 */
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { composeMessage, createIntent, generateSigningKey } from "mailpact";
import { createHandler, DEFAULT_LIMITS, RESERVED_LOCAL_PARTS } from "../dist/index.js";
import { Store } from "../dist/db.js";
import { MailService, solvePow } from "../dist/service.js";
import { openSqliteFile } from "../dist/node.js";

const BUDGET_MS = 10;
// The message size limit of the free deployment (deploy/free/wrangler.jsonc).
const wranglerVars = JSON.parse(readFileSync(new URL("../deploy/free/wrangler.jsonc", import.meta.url), "utf8").replace(/^\s*\/\/.*$/gm, "")).vars;
const MAX_BYTES = Number(wranglerVars.MPS_LIMIT_MAX_MESSAGE_BYTES);
const kb = (n) => `${Math.round(n / 1024)} KB`;
// Like the deploy script, which makes the DKIM key outside the Worker.
const dkimPrivateKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" });
const ADMIN = "a".repeat(40);
const INBOUND = "i".repeat(40);
const args = new Set(process.argv.slice(2));

const outbox = [];
const transport = {
  kind: "relay",
  async deliver(raw, from, to) {
    outbox.push({ raw: raw.toString("latin1"), from, to });
    return { accepted: to, rejected: [] };
  },
};
const dnsAnswers = new Map();
const resolver = async (name, rr) => {
  const v = dnsAnswers.get(`${rr} ${name.toLowerCase()}`);
  if (v) return v;
  throw Object.assign(new Error(`ENOTFOUND ${name}`), { code: "ENOTFOUND" });
};
const cfg = {
  serviceName: "CPU budget",
  serviceDomain: "agents.test",
  publicBaseUrl: "https://api.agents.test",
  mailHost: "api.agents.test",
  dkimSelector: "mps1",
  dataDir: "",
  httpPort: 0,
  smtpPort: 0,
  listenHost: "127.0.0.1",
  outbound: { type: "relay", host: "relay.test" },
  limits: { ...DEFAULT_LIMITS, outsideSendsPerDay: 1000, maxMessageBytes: 3_000_000 },
  reservedLocalParts: RESERVED_LOCAL_PARTS,
  resolver,
  trustProxy: false,
  allowCustomDomains: false,
  signups: "invite",
  adminSecret: ADMIN,
  inboundSecret: INBOUND,
  dkimPrivateKey,
};

const results = [];
function cpu(fn) {
  return async (...a) => {
    const t = process.cpuUsage();
    const out = await fn(...a);
    const d = process.cpuUsage(t);
    return { out, ms: (d.user + d.system) / 1000 };
  };
}
const N = 10; // runs per request; the first WARM are not counted (V8 compiles code on first use)
const WARM = 3;
/** Runs a request several times (fresh data each time) and keeps the median. */
async function measure(label, how, make, runs = N) {
  const times = [];
  let last;
  for (let i = 0; i < runs; i++) {
    const req = await make(i);
    const { out, ms } = await cpu(() => handle(req, { ip: `198.51.100.${(i % 200) + 1}` }))();
    if (!out.ok && !(label.startsWith("Refused") && out.status >= 400)) throw new Error(`${label}: ${out.status} ${await out.text()}`);
    last = out;
    if (i >= Math.min(WARM, runs - 1)) times.push(ms);
  }
  times.sort((a, b) => a - b);
  const median = times[Math.floor(times.length / 2)];
  results.push({ label, how, median_ms: +median.toFixed(2), worst_ms: +times.at(-1).toFixed(2) });
  return last;
}
const json = (method, path, body, key) =>
  new Request(`https://api.agents.test${path}`, {
    method,
    headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

// --- First start (happens once, ever) -------------------------------------
let svc;
const first = cpu(async () => {
  svc = new MailService(cfg, { store: new Store(openSqliteFile(":memory:")), transport });
})();
const firstMs = (await first).ms;
const handle = createHandler(svc);
results.push({ label: "First start ever (DKIM key given)", how: "once", median_ms: +firstMs.toFixed(2), worst_ms: +firstMs.toFixed(2) });

// Warm-up, like a Worker that has served a few requests already.
for (let i = 0; i < 5; i++) await handle(json("GET", "/"), { ip: "198.51.100.1" });

await measure("Service info (GET /)", "often", () => json("GET", "/"));
await measure("Make an invite (admin)", "rare", () => json("POST", "/v0/admin/invites", { count: 1 }, ADMIN));

// Sign-ups
const accounts = [];
await measure("Person signs up (sends a code)", "rare", async (i) => {
  const invite = svc.createInvite();
  return json("POST", "/v0/accounts", { owner_email: `owner${i}@people.test`, invite });
}).then(() => {});
for (let i = 0; i < N; i++) {
  const invite = svc.createInvite();
  const r = await handle(json("POST", "/v0/accounts", { owner_email: `p${i}@people.test`, invite }), { ip: `203.0.113.${i + 1}` });
  const { api_key } = await r.json();
  const code = /confirmation code is: (\d{6})/.exec(outbox.filter((m) => m.to.includes(`p${i}@people.test`)).at(-1).raw)[1];
  accounts.push({ key: api_key, code, owner: `p${i}@people.test` });
}
await measure("Confirm owner email", "rare", (i) => json("POST", "/v0/accounts/verify", { code: accounts[i].code }, accounts[i].key));
const inboxes = [];
await measure("Create an inbox", "rare", async (i) => json("POST", "/v0/inboxes", { local_part: `agent${i}` }, accounts[i].key));
for (let i = 0; i < N; i++) {
  const r = await handle(json("POST", "/v0/inboxes", { local_part: `bot${i}` }, accounts[i].key), { ip: "198.51.100.9" });
  inboxes.push({ ...(await r.json()), owner: accounts[i].owner, key: accounts[i].key });
}

// Agent self-signup: the agent does the hard work (proof of work), the service only checks it.
const challenges = [];
for (let i = 0; i < N; i++) {
  const c = await (await handle(json("GET", "/v0/agent-signup/challenge"), { ip: "198.51.100.9" })).json();
  challenges.push({ challenge: c.challenge, nonce: solvePow(c.challenge, c.difficulty) });
}
await measure("Agent signs itself up (checks proof of work)", "rare", (i) =>
  json("POST", "/v0/agent-signup", { owner_email: `agentowner${i}@people.test`, local_part: `self${i}`, invite: svc.createInvite(), ...challenges[i] }),
);

// Sending
const sk = await generateSigningKey("cpu-1");
const plain = (from, to, i, size = 0) =>
  composeMessage({ from, to: [to], subject: `Test ${i}`, agentOf: [inboxes[i].owner], autonomy: "autonomous", text: "Hello! ".repeat(20) + "x".repeat(size), date: new Date() });
const send = async (inbox, to, raw) => json("POST", "/v0/messages", { from: inbox.address, to: [to], raw: Buffer.from(raw, "binary").toString("base64") }, inbox.token);
await measure("Send plain mail to another inbox here", "every day", async (i) => send(inboxes[i], inboxes[(i + 1) % N].address, (await plain(inboxes[i].address, inboxes[(i + 1) % N].address, i)).raw));
await measure("Send signed Mailpact mail to another inbox here", "every day", async (i) => {
  const from = inboxes[i].address;
  const to = inboxes[(i + 1) % N].address;
  const intent = createIntent({ type: "schedule.propose", summary: "Meet Tuesday at 10:00 UTC?", from, to: [to], data: { slots: ["2026-12-22T10:00:00Z"] } });
  const m = await composeMessage({ from, to: [to], subject: "Meeting", agentOf: [inboxes[i].owner], autonomy: "autonomous", text: "Can we meet Tuesday at 10:00 UTC?", intent, signingKey: sk.signingKey, date: new Date() });
  return send(inboxes[i], to, m.raw);
});
await measure("Send mail to an outside address (DKIM-signs it)", "every day", async (i) => send(inboxes[i], `friend${i}@gmail.test`, (await plain(inboxes[i].address, `friend${i}@gmail.test`, i)).raw));
await measure(`Send a ${kb(MAX_BYTES)} message (the free limit) outside`, "sometimes", async (i) => send(inboxes[i], `big${i}@gmail.test`, (await plain(inboxes[i].address, `big${i}@gmail.test`, i, MAX_BYTES - 6000)).raw));
await measure("Send a 1 MB message outside (paid plans only)", "never on free", async (i) => send(inboxes[i], `huge${i}@gmail.test`, (await plain(inboxes[i].address, `huge${i}@gmail.test`, i, 1_000_000)).raw), 4);

// Reading
await measure("List an inbox's messages", "every day", (i) => json("GET", "/v0/messages", undefined, inboxes[i].token));
const list = await (await handle(json("GET", "/v0/messages", undefined, inboxes[1].token), { ip: "198.51.100.9" })).json();
const msgId = (list.messages ?? list.items ?? [])[0]?.id;
if (msgId) await measure("Download one message", "every day", () => json("GET", `/v0/messages/${msgId}/raw`, undefined, inboxes[1].token));
await measure("Publish discovery policy (mailpact.json)", "often", () => json("GET", "/v0/policy/agents.test/mailpact.json"));

// Incoming mail from the outside world (Cloudflare Email Routing -> Worker -> here)
const outside = (i, size = 0) =>
  `Received: from mail-ot1.gmail.test (mail-ot1.gmail.test [192.0.2.${i + 1}])\r\n\tby mx.cloudflare.net with ESMTPS\r\nFrom: Friend <friend${i}@gmail.test>\r\nTo: ${inboxes[i].address}\r\nSubject: Hi ${i}\r\nDate: ${new Date().toUTCString()}\r\nMessage-ID: <m${i}.${Date.now()}@gmail.test>\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${"Hello there. ".repeat(40)}${"y".repeat(size)}\r\n`;
const inbound = (i, size) =>
  new Request("https://service.internal/v0/inbound/raw", {
    method: "POST",
    headers: { authorization: `Bearer ${INBOUND}`, "content-type": "message/rfc822", "x-envelope-from": `friend${i}@gmail.test`, "x-envelope-to": inboxes[i].address, "x-remote-ip": `192.0.2.${i + 1}`, "x-remote-helo": "mail-ot1.gmail.test" },
    body: Buffer.from(outside(i, size), "latin1"),
  });
await measure("Receive a normal email from outside", "every day", (i) => inbound(i, 0));
await measure(`Receive a ${kb(MAX_BYTES)} email (the free limit)`, "sometimes", (i) => inbound(i, MAX_BYTES - 2000));
await measure("Refused: unknown inbox", "often", () =>
  new Request("https://service.internal/v0/inbound/raw", { method: "POST", headers: { authorization: `Bearer ${INBOUND}`, "x-envelope-from": "x@gmail.test", "x-envelope-to": "nobody@agents.test" }, body: "Subject: x\r\n\r\nx\r\n" }),
);

// The Worker in front (worker.ts): it only forwards to the Durable Object. Its own share
// for incoming mail is copying the message and reading one header line (worker-email.ts).
const { connectionInfo } = await import("../dist/worker-email.js");
const big = Buffer.from(outside(0, MAX_BYTES - 2000), "latin1");
const t = process.cpuUsage();
for (let i = 0; i < 20; i++) {
  const raw = new Uint8Array(await new Response(new Blob([big]).stream()).arrayBuffer());
  connectionInfo(raw);
}
const d = process.cpuUsage(t);
results.push({ label: `Worker front: pass on a ${kb(MAX_BYTES)} email`, how: "sometimes", median_ms: +((d.user + d.system) / 1000 / 20).toFixed(2), worst_ms: null });

svc.close();
if (args.has("--json")) {
  console.log(JSON.stringify({ budget_ms: BUDGET_MS, results }, null, 2));
} else {
  const w = Math.max(...results.map((r) => r.label.length));
  console.log(`CPU time per request (budget on Cloudflare's free plan: ${BUDGET_MS} ms)\n`);
  console.log(`${"Request".padEnd(w)}  How often      Median   Worst   Fits?`);
  for (const r of results) {
    const fits = r.median_ms <= BUDGET_MS ? "yes" : r.how === "never on free" ? "n/a" : "OVER";
    console.log(`${r.label.padEnd(w)}  ${r.how.padEnd(13)} ${String(r.median_ms).padStart(6)}  ${String(r.worst_ms ?? "-").padStart(6)}   ${fits}`);
  }
}
// --strict fails on anything the free deployment can do that is over budget.
// The margin allows for CI machines, which are slower than Cloudflare's.
const MARGIN = Number(process.env.CPU_BUDGET_MARGIN ?? "1.5");
const over = results.filter((r) => r.how !== "never on free" && r.median_ms > BUDGET_MS * MARGIN);
if (args.has("--strict") && over.length) {
  console.error(`\nOver budget: ${over.map((r) => r.label).join(", ")}`);
  process.exit(1);
}
