#!/usr/bin/env node
/**
 * Sets up and deploys the free (Cloudflare + Resend) deployment. Safe to run
 * again: every step checks what already exists. Meant for the "Deploy free
 * service" GitHub Actions workflow, which passes the two keys as secrets.
 *
 *   node deploy/free/setup.mjs deploy          set up everything and deploy
 *   node deploy/free/setup.mjs invite [n] [note]  email n single-use invite codes to OPERATOR_EMAIL
 *   node deploy/free/setup.mjs usage            email the usage report to OPERATOR_EMAIL
 *   node deploy/free/setup.mjs revoke-invites     make every unused invite code stop working
 *   node deploy/free/setup.mjs status          show what is set up
 *
 * Environment: CLOUDFLARE_API_TOKEN, RESEND_API_KEY (deploy only).
 * Output lines starting with "::notice" show up on the workflow run's page.
 */
import { execFileSync } from "node:child_process";
import { createHmac, generateKeyPairSync } from "node:crypto";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const wranglerConfig = join(here, "wrangler.jsonc");
const conf = JSON.parse(readFileSync(wranglerConfig, "utf8").replace(/^\s*\/\/.*$/gm, ""));
// SETUP_TEST_* variables point the script at pretend services, for
// test/setup-script.test.ts. They are never set in the real workflow.
const DOMAIN = conf.vars.MPS_DOMAIN;
/** Resend is used only when the Worker sends through it (MPS_OUTBOUND=relay). */
const USE_RESEND = conf.vars.MPS_OUTBOUND === "relay";
const API_URL = process.env.SETUP_TEST_API_URL ?? conf.vars.MPS_PUBLIC_URL;
const API_HOST = new URL(API_URL).hostname;
const SCRIPT = conf.name;

const CF = process.env.SETUP_TEST_CLOUDFLARE_API ?? "https://api.cloudflare.com/client/v4";
const RESEND = process.env.SETUP_TEST_RESEND_API ?? "https://api.resend.com";
const DOH = process.env.SETUP_TEST_DOH ?? "https://cloudflare-dns.com/dns-query";
const POLL_MS = Number(process.env.SETUP_TEST_POLL_MS ?? "") || 30_000;
const cfToken = process.env.CLOUDFLARE_API_TOKEN;
const SECRETS_URL = "https://github.com/rektyrekt/mailpact/settings/secrets/actions";

/** Secrets the service needs, derived from the Cloudflare token so nothing extra has to be stored. A new token means new values (the next deploy updates the Worker). */
const derived = (label) => createHmac("sha256", cfToken ?? "").update(`mailpact-free:${label}`).digest("base64url");
const ADMIN_SECRET = derived("admin");
const INBOUND_SECRET = derived("inbound");

/** A short report on the workflow run's page (GitHub shows it as the run's "summary"). */
const report = [];
function say(line = "") {
  report.push(line);
  console.log(line.replace(/[*`]/g, ""));
}
function flushReport() {
  if (process.env.GITHUB_STEP_SUMMARY && report.length) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${report.join("\n")}\n`);
  report.length = 0;
}

function fail(msg) {
  say(`\n**Stopped:** ${msg}`);
  flushReport();
  console.log(`::error::${msg}`);
  process.exit(1);
}
if (!cfToken) fail(`The CLOUDFLARE_API_TOKEN secret is missing. Add it at ${SECRETS_URL} (see service/deploy/free/README.md), then run this again.`);
function notice(title, msg) {
  console.log(`::notice title=${title}::${msg.replace(/\n/g, "%0A")}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function cf(method, path, body) {
  const res = await fetch(`${CF}${path}`, {
    method,
    headers: { authorization: `Bearer ${cfToken}`, "content-type": "application/json" },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || j.success === false) {
    const why = (j.errors ?? []).map((e) => `${e.code}: ${e.message}`).join("; ") || res.statusText;
    const err = new Error(`Cloudflare ${method} ${path}: ${why}`);
    err.status = res.status;
    throw err;
  }
  return j.result;
}

async function resend(method, path, body) {
  const key = process.env.RESEND_API_KEY;
  if (!key) fail(`The RESEND_API_KEY secret is missing. Add it at ${SECRETS_URL} (see service/deploy/free/README.md), then run this again.`);
  const res = await fetch(`${RESEND}${path}`, {
    method,
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Resend ${method} ${path}: ${j.message ?? res.statusText}`);
  return j;
}

// --- Cloudflare: account and zone ---------------------------------------------

async function account() {
  const accounts = await cf("GET", "/accounts");
  if (!accounts.length) fail("The Cloudflare token can't see any account. Make the token again with the link in the README.");
  return accounts[0];
}

async function zone(acct) {
  const found = await cf("GET", `/zones?name=${DOMAIN}`);
  if (found.length) return found[0];
  console.log(`Adding ${DOMAIN} to Cloudflare...`);
  return cf("POST", "/zones", { name: DOMAIN, account: { id: acct.id }, type: "full" });
}

// --- Cloudflare DNS ---------------------------------------------------------------

const full = (name) => (name === "@" || name === DOMAIN ? DOMAIN : name.endsWith(`.${DOMAIN}`) ? name : `${name}.${DOMAIN}`);
const unquote = (v) => v.replace(/^"(.*)"$/s, "$1");
/** What makes two TXT records "the same kind" at one name (v=spf1, v=DKIM1, ...). */
const kind = (type, value) => (type === "TXT" ? unquote(value).split(";")[0].split(" ")[0].trim().toLowerCase().replace(/^p=.*/, "v=dkim1") : type);

async function upsert(zoneId, rec) {
  const name = full(rec.name);
  const existing = await cf("GET", `/zones/${zoneId}/dns_records?type=${rec.type}&name=${name}&per_page=100`);
  const same = existing.filter((r) => kind(r.type, r.content) === kind(rec.type, rec.value) && (rec.type !== "MX" || r.content === rec.value));
  const body = { type: rec.type, name, content: rec.type === "TXT" ? `"${unquote(rec.value)}"` : rec.value, ttl: 1, ...(rec.priority !== undefined ? { priority: rec.priority } : {}), ...(rec.type === "CNAME" ? { proxied: false } : {}) };
  if (same.length) {
    const r0 = same[0];
    if (unquote(r0.content) !== unquote(rec.value) || (rec.priority !== undefined && r0.priority !== rec.priority)) {
      await cf("PUT", `/zones/${zoneId}/dns_records/${r0.id}`, body);
      console.log(`  updated ${rec.type} ${name}`);
    } else console.log(`  ok      ${rec.type} ${name}`);
    for (const extra of same.slice(1)) await cf("DELETE", `/zones/${zoneId}/dns_records/${extra.id}`);
  } else {
    await cf("POST", `/zones/${zoneId}/dns_records`, body);
    console.log(`  added   ${rec.type} ${name}`);
  }
}

// --- Steps --------------------------------------------------------------------------

async function setupResend(zoneId) {
  console.log("Resend (sending)...");
  const list = await resend("GET", "/domains");
  let d = list.data.find((x) => x.name === DOMAIN);
  if (!d) d = await resend("POST", "/domains", { name: DOMAIN });
  // Tracking rewrites the message, which would break our DKIM signature.
  await resend("PATCH", `/domains/${d.id}`, { open_tracking: false, click_tracking: false }).catch((e) => console.log(`  (could not turn off tracking: ${e.message})`));
  const full = await resend("GET", `/domains/${d.id}`);
  for (const r of full.records ?? []) {
    if (!["DKIM", "SPF"].includes(r.record)) continue; // no tracking or receiving records: Cloudflare receives our mail
    await upsert(zoneId, { type: r.type, name: r.name, value: r.value, ...(r.priority !== undefined ? { priority: r.priority } : {}) });
  }
  if (full.status !== "verified") await resend("POST", `/domains/${d.id}/verify`).catch(() => {});
  return full.status;
}

/**
 * Cloudflare Email Sending: the domain must be "onboarded" before the Worker
 * can mail people outside the account (on Workers Paid). Cloudflare adds the
 * cf-bounce records itself. Needs the token's Email Sending permission; if it
 * is missing, say how to do it by hand and carry on.
 */
async function setupEmailSending(zoneId) {
  if (conf.vars.MPS_OUTBOUND !== "cloudflare") return "not used";
  try {
    const list = await cf("GET", `/zones/${zoneId}/email/sending/subdomains`);
    const have = (Array.isArray(list) ? list : []).find((d) => d.name === DOMAIN);
    if (have) {
      say(`- Email Sending: ${DOMAIN} is onboarded`);
      return "onboarded";
    }
    await cf("POST", `/zones/${zoneId}/email/sending/subdomains`, { name: DOMAIN });
    say(`- Email Sending: onboarded ${DOMAIN}`);
    return "onboarded";
  } catch (e) {
    say(`- Email Sending: not onboarded (${e.message}). In the dashboard: Compute > Email Service > Email Sending > Onboard Domain > ${DOMAIN}.`);
    return `not onboarded (${e.message})`;
  }
}

/**
 * Mail to abuse@ and postmaster@ is forwarded to OPERATOR_EMAIL, which
 * Cloudflare only allows to a verified Email Routing destination address.
 * Reports whether it is verified, without printing the address (public log).
 */
async function checkOperatorForward(accountId) {
  const op = process.env.OPERATOR_EMAIL?.trim().toLowerCase();
  if (!op) return "off (no OPERATOR_EMAIL secret)";
  try {
    const list = await cf("GET", `/accounts/${accountId}/email/routing/addresses?per_page=50`);
    const hit = (Array.isArray(list) ? list : []).find((a) => a.email?.toLowerCase() === op);
    if (hit?.verified) return "on (operator address is verified)";
    return "NOT working yet: the OPERATOR_EMAIL address isn't a verified destination in Cloudflare (Email Routing > Destination addresses)";
  } catch (e) {
    return `on, but couldn't check the operator address is verified (${e.message})`;
  }
}

async function setupEmailRouting(zoneId) {
  console.log("Cloudflare Email Routing (receiving)...");
  let er = await cf("GET", `/zones/${zoneId}/email/routing`).catch(() => null);
  if (!er?.enabled) er = await cf("POST", `/zones/${zoneId}/email/routing/dns`, {});
  await cf("PUT", `/zones/${zoneId}/email/routing/rules/catch_all`, {
    name: "All mail to the agent mail service",
    enabled: true,
    matchers: [{ type: "all" }],
    actions: [{ type: "worker", value: [SCRIPT] }],
  });
  console.log("  catch-all -> Worker");
}

// Wrangler is Cloudflare's command-line tool. We use the version pinned in
// package-lock.json (npm ci installs it), so every deploy uses the same one.
function wrangler(args, { capture = false } = {}) {
  const [cmd, pre] = process.env.SETUP_TEST_WRANGLER ? [process.execPath, [process.env.SETUP_TEST_WRANGLER]] : ["npx", ["--no-install", "wrangler"]];
  try {
    const out = execFileSync(cmd, [...pre, ...args, "-c", wranglerConfig], {
      cwd: join(here, "..", ".."),
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
      env: { ...process.env, CLOUDFLARE_API_TOKEN: cfToken },
    });
    if (!capture) process.stdout.write(out);
    return out;
  } catch (e) {
    const text = `${e.stdout ?? ""}\n${e.stderr ?? ""}`;
    if (!capture) process.stdout.write(text);
    // Wrangler's own error lines, so the reason shows on the run's page.
    const why = text
      .split("\n")
      .filter((l) => /\[ERROR\]|error|code: \d+/i.test(l))
      .map((l) => l.replace(/\x1b\[[0-9;]*m/g, "").trim())
      .filter(Boolean)
      .slice(0, 6)
      .join(" | ");
    throw new Error(`wrangler ${args[0]} failed${why ? `: ${why}` : ""}`);
  }
}

/** Names of the secrets the Worker already has (none if it isn't deployed yet). */
function existingSecrets() {
  try {
    return new Set(JSON.parse(wrangler(["secret", "list", "--format", "json"], { capture: true })).map((s) => s.name));
  } catch {
    return new Set();
  }
}

/**
 * Deploys the code and its secrets in one step, so the service never starts
 * without them. The secrets go through a temporary file that only this
 * process can read, deleted right after.
 */
/**
 * A new Cloudflare account has no workers.dev subdomain until someone opens
 * the Workers page once, and deploys fail without it. Make one if missing.
 */
async function ensureWorkersSubdomain(accountId) {
  const cur = await cf("GET", `/accounts/${accountId}/workers/subdomain`).catch(() => null);
  if (cur?.subdomain) return;
  const name = `mailpact-${createHmac("sha256", accountId).update("subdomain").digest("hex").slice(0, 8)}`;
  await cf("PUT", `/accounts/${accountId}/workers/subdomain`, { subdomain: name });
  console.log(`  made the account's workers.dev subdomain (${name})`);
}

function deployWorker() {
  const secrets = { MPS_INBOUND_SECRET: INBOUND_SECRET, MPS_ADMIN_SECRET: ADMIN_SECRET, ...(USE_RESEND ? { MPS_RELAY_PASSWORD: process.env.RESEND_API_KEY } : {}) };
  // Mail to abuse@ and postmaster@ is also forwarded to the operator. A
  // secret, so the address never shows in the code or this public log.
  if (process.env.OPERATOR_EMAIL) secrets.MPS_OPERATOR_EMAIL = process.env.OPERATOR_EMAIL;
  // The domain's DKIM key ("the service's signature stamp"). Made here, once,
  // because making it inside the Worker takes more computing time than the
  // free plan allows. Later deploys keep the one the Worker already has.
  if (!existingSecrets().has("MPS_DKIM_PRIVATE_KEY")) {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    secrets.MPS_DKIM_PRIVATE_KEY = privateKey.export({ type: "pkcs8", format: "pem" });
    console.log("  made the domain's DKIM key (first deploy)");
  }
  const dir = mkdtempSync(join(process.env.RUNNER_TEMP ?? tmpdir(), "mps-"));
  const file = join(dir, "secrets.json");
  try {
    writeFileSync(file, JSON.stringify(secrets), { mode: 0o600 });
    wrangler(["deploy", "--secrets-file", file]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function serviceDns(zoneId) {
  console.log(`Waiting for ${API_URL} ...`);
  for (let i = 0; i < 30; i++) {
    try {
      const r = await fetch(`${API_URL}/v0/admin/dns`, { headers: { authorization: `Bearer ${ADMIN_SECRET}` } });
      if (r.ok) {
        const { records } = await r.json();
        for (const rec of records) {
          // Cloudflare is our MX (Email Routing set it up) and its SPF; we add DKIM, DMARC and Mailpact discovery.
          if (rec.type === "MX" || /^v=spf1/i.test(rec.value)) continue;
          await upsert(zoneId, rec);
        }
        return true;
      }
      console.log(`  ${r.status}, retrying`);
    } catch (e) {
      console.log(`  not reachable yet (${e.cause?.code ?? e.message})`);
    }
    await sleep(POLL_MS / 3);
  }
  return false;
}

/** Checks both keys before changing anything, with a plain answer if one is wrong. */
async function preflight() {
  say("### Checking the keys");
  const v = await cf("GET", "/user/tokens/verify").catch(() => null);
  if (v && v.status !== "active") fail(`The Cloudflare token is ${v.status}. Make a new one with the link in service/deploy/free/README.md and save it at ${SECRETS_URL}.`);
  const acct = await account().catch((e) => fail(`Cloudflare didn't accept the token (${e.message}). Make a new one with the link in the README and save it at ${SECRETS_URL}.`));
  say(`- Cloudflare key: works (account "${acct.name}")`);
  if (USE_RESEND) {
    await resend("GET", "/domains").catch((e) => fail(`Resend didn't accept the key (${e.message}). Make a new key with **Full access** at https://resend.com/api-keys and save it at ${SECRETS_URL}.`));
    say("- Resend key: works");
  } else say("- Sending: Cloudflare Email Sending (no Resend key needed)");
  return acct;
}

/**
 * After the nameservers are changed at DigitalPlat, Cloudflare checks them
 * now and then. We ask it to check now, and wait a while, so one run of the
 * workflow can usually finish everything.
 */
async function waitForActive(z) {
  const minutes = Number(process.env.WAIT_MINUTES ?? "15") || 0;
  const until = Date.now() + minutes * 60_000;
  let cur = z;
  let asked = false;
  while (cur.status !== "active" && Date.now() < until) {
    if (!asked) {
      await cf("PUT", `/zones/${z.id}/activation_check`).catch(() => {});
      asked = true;
      console.log(`Waiting up to ${minutes} minutes for Cloudflare to see the new nameservers...`);
    }
    await sleep(POLL_MS);
    cur = await cf("GET", `/zones/${z.id}`);
  }
  return cur;
}

/** After deploying: does it answer like the real thing, from the outside? */
async function smokeTest() {
  const checks = [];
  const check = async (what, fn) => {
    try {
      const ok = await fn();
      checks.push(`- ${ok ? "✅" : "❌"} ${what}`);
      return ok;
    } catch (e) {
      checks.push(`- ❌ ${what} (${e.cause?.code ?? e.message})`);
      return false;
    }
  };
  const doh = async (name, type) => (await (await fetch(`${DOH}?name=${name}&type=${type}`, { headers: { accept: "application/dns-json" } })).json()).Answer ?? [];
  await check(`API answers at ${API_URL}`, async () => (await (await fetch(`${API_URL}/`)).json()).domain === DOMAIN);
  await check("Discovery file is published", async () => (await fetch(`${API_URL}/v0/policy/${DOMAIN}/mailpact.json`)).ok);
  await check("Mail for the domain goes to Cloudflare (MX record)", async () => (await doh(DOMAIN, "MX")).some((a) => /mx\.cloudflare\.net/i.test(a.data)));
  await check("DKIM key is in DNS (mps1._domainkey)", async () => (await doh(`mps1._domainkey.${DOMAIN}`, "TXT")).some((a) => /p=/.test(a.data)));
  await check("DMARC record is in DNS", async () => (await doh(`_dmarc.${DOMAIN}`, "TXT")).some((a) => /v=DMARC1/i.test(a.data)));
  await check("Mailpact discovery record is in DNS (_mailpact)", async () => (await doh(`_mailpact.${DOMAIN}`, "TXT")).length > 0);
  say("\n### Live checks");
  for (const c of checks) say(c);
  return checks.every((c) => c.includes("✅"));
}

async function deploy() {
  say(`## Deploying ${DOMAIN}`);
  const acct = await preflight();
  process.env.CLOUDFLARE_ACCOUNT_ID = acct.id;
  let z = await zone(acct);
  if (z.status !== "active") z = await waitForActive(z);
  if (z.status !== "active") {
    say("\n### Next step: point the domain at Cloudflare (on your phone)");
    say(`Cloudflare has the domain, but it isn't active yet (status: ${z.status}). This step only you can do:`);
    say(`1. At your domain registrar, open **${DOMAIN}**.`);
    say("2. Replace the nameservers with these two:");
    for (const ns of z.name_servers) say(`   - \`${ns}\``);
    say("3. Run this workflow again. It waits for Cloudflare to notice (usually minutes, sometimes a few hours) and then finishes everything.");
    notice("Next step: point the domain at Cloudflare", `At your domain registrar, set the nameservers to:\n${z.name_servers.join("\n")}\nThen run this workflow again.`);
    return;
  }
  say("- Domain: active on Cloudflare");
  const resendStatus = USE_RESEND ? await setupResend(z.id) : "not used";
  console.log("Deploying the Worker...");
  await ensureWorkersSubdomain(acct.id);
  deployWorker();
  await setupEmailRouting(z.id);
  const sending = await setupEmailSending(z.id);
  notice("Email Sending", sending);
  notice("abuse@ and postmaster@ forwarding", await checkOperatorForward(acct.id));
  const dnsOk = await serviceDns(z.id);
  if (dnsOk) await sleep(POLL_MS / 6); // let DNS answer the new records
  const live = await smokeTest();
  say(live ? "\n**Everything is live.** Next: run this workflow with `invite` to make a sign-up code." : "\nSome checks failed. New DNS records can take a few minutes; run `status` in a few minutes to check again.");
  notice(
    "Deployed",
    `API: ${API_URL}\nMail: <name>@${DOMAIN}\nResend domain: ${resendStatus === "verified" || resendStatus === "not used" ? resendStatus : `${resendStatus} (verification is running; run again in a few minutes to check)`}\nService DNS records: ${dnsOk ? "set" : "NOT set yet (the API wasn't reachable); run again in a few minutes"}`,
  );
}

/**
 * Invite codes are emailed to the operator (the OPERATOR_EMAIL secret), never
 * printed: this repository is public, so anything in a workflow's log or
 * summary can be read by anyone.
 */
async function invite(n = "1", note = "") {
  const to = process.env.OPERATOR_EMAIL;
  if (!to) fail(`Invite codes are emailed, never shown here (this log is public). Add your email address as the OPERATOR_EMAIL secret at ${SECRETS_URL}, then run this again.`);
  const res = await fetch(`${API_URL}/v0/admin/invites`, {
    method: "POST",
    headers: { authorization: `Bearer ${ADMIN_SECRET}`, "content-type": "application/json" },
    body: JSON.stringify({ count: Number(n) || 1, email_to: to, ...(note ? { note } : {}) }),
  });
  const j = await res.json();
  if (!res.ok) fail(`Could not make invites: ${j.error?.message ?? res.status}`);
  notice("Invite codes sent", `${j.count} invite code(s) were emailed to the operator address. They are not shown here because this log is public.`);
}

/** Every unused invite code stops working (for codes that may have leaked). */
async function revokeInvites() {
  const res = await fetch(`${API_URL}/v0/admin/invites/revoke`, { method: "POST", headers: { authorization: `Bearer ${ADMIN_SECRET}` } });
  const j = await res.json();
  if (!res.ok) fail(`Could not revoke invites: ${j.error?.message ?? res.status}`);
  notice("Invites revoked", `${j.revoked} unused invite code(s) stopped working.`);
}

/** Email the operator the usage report now (numbers stay out of this public log). */
async function usage() {
  const res = await fetch(`${API_URL}/v0/admin/usage/email`, { method: "POST", headers: { authorization: `Bearer ${ADMIN_SECRET}` } });
  const j = await res.json();
  if (!res.ok) fail(`Could not send the usage report: ${j.error?.message ?? res.status}`);
  notice("Usage report", j.sent ? "The usage report was emailed to the operator address. It isn't shown here because this log is public." : "The report could not be sent (today's operator mail cap may be used up). Try again tomorrow.");
}

async function status() {
  const acct = await account();
  const found = await cf("GET", `/zones?name=${DOMAIN}`);
  if (!found.length) {
    notice("Status", `${DOMAIN} isn't on Cloudflare yet. Run the workflow with "deploy".`);
    return;
  }
  const z = found[0];
  const lines = [`Zone ${DOMAIN}: ${z.status}${z.status !== "active" ? ` (nameservers: ${z.name_servers.join(", ")})` : ""}`];
  if (z.status === "active") {
    const er = await cf("GET", `/zones/${z.id}/email/routing`).catch(() => null);
    lines.push(`Email Routing: ${er?.enabled ? "on" : "off"}`);
  }
  if (USE_RESEND && process.env.RESEND_API_KEY) {
    const d = (await resend("GET", "/domains")).data.find((x) => x.name === DOMAIN);
    lines.push(`Resend domain: ${d ? d.status : "not added"}`);
  }
  const h = await fetch(`${API_URL}/healthz`).then((r) => r.status).catch(() => "unreachable");
  lines.push(`API ${API_URL}: ${h}`);
  notice("Status", lines.join("\n"));
  say(`## Status of ${DOMAIN}`);
  for (const l of lines) say(`- ${l}`);
  if (z.status === "active") await smokeTest();
}

const [cmd, ...rest] = process.argv.slice(2);
const run = { deploy, invite, status, usage, "revoke-invites": revokeInvites }[cmd ?? ""];
if (!run) fail("Usage: setup.mjs deploy | invite [n] [note] | revoke-invites | usage | status");
await run(...rest)
  .catch((e) => fail(e.message))
  .finally(flushReport);
