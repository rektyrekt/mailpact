#!/usr/bin/env node
/**
 * Sets up and deploys the free (Cloudflare + Resend) deployment. Safe to run
 * again: every step checks what already exists. Meant for the "Deploy free
 * service" GitHub Actions workflow, which passes the two keys as secrets.
 *
 *   node deploy/free/setup.mjs deploy          set up everything and deploy
 *   node deploy/free/setup.mjs invite [n] [note]  make n single-use invite codes
 *   node deploy/free/setup.mjs status          show what is set up
 *
 * Environment: CLOUDFLARE_API_TOKEN, RESEND_API_KEY (deploy only).
 * Output lines starting with "::notice" show up on the workflow run's page.
 */
import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const wranglerConfig = join(here, "wrangler.jsonc");
const conf = JSON.parse(readFileSync(wranglerConfig, "utf8").replace(/^\s*\/\/.*$/gm, ""));
const DOMAIN = conf.vars.MPS_DOMAIN;
const API_URL = conf.vars.MPS_PUBLIC_URL;
const API_HOST = new URL(API_URL).hostname;
const SCRIPT = conf.name;

const CF = "https://api.cloudflare.com/client/v4";
const cfToken = process.env.CLOUDFLARE_API_TOKEN;
if (!cfToken) fail("CLOUDFLARE_API_TOKEN is not set. Add it as a repository secret (see deploy/free/README.md).");

/** Secrets the service needs, derived from the Cloudflare token so nothing extra has to be stored. A new token means new values (the next deploy updates the Worker). */
const derived = (label) => createHmac("sha256", cfToken).update(`mailpact-free:${label}`).digest("base64url");
const ADMIN_SECRET = derived("admin");
const INBOUND_SECRET = derived("inbound");

function fail(msg) {
  console.log(`::error::${msg}`);
  process.exit(1);
}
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
  if (!key) fail("RESEND_API_KEY is not set. Add it as a repository secret (see deploy/free/README.md).");
  const res = await fetch(`https://api.resend.com${path}`, {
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

function wrangler(args, input) {
  return execFileSync("npx", ["--yes", "wrangler@4", ...args, "-c", wranglerConfig], {
    cwd: join(here, "..", ".."),
    input,
    stdio: [input === undefined ? "inherit" : "pipe", "inherit", "inherit"],
    env: { ...process.env, CLOUDFLARE_API_TOKEN: cfToken },
  });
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
    await sleep(10_000);
  }
  return false;
}

async function deploy() {
  const acct = await account();
  process.env.CLOUDFLARE_ACCOUNT_ID = acct.id;
  const z = await zone(acct);
  if (z.status !== "active") {
    notice(
      "Next step: point the domain at Cloudflare",
      `${DOMAIN} is added to Cloudflare but not active yet (status: ${z.status}).\nAt DigitalPlat, set the nameservers to:\n${z.name_servers.join("\n")}\nThen run this workflow again.`,
    );
    return;
  }
  const resendStatus = await setupResend(z.id);
  console.log("Deploying the Worker...");
  wrangler(["deploy"]);
  wrangler(["secret", "bulk"], JSON.stringify({ MPS_RELAY_PASSWORD: process.env.RESEND_API_KEY, MPS_INBOUND_SECRET: INBOUND_SECRET, MPS_ADMIN_SECRET: ADMIN_SECRET }));
  await setupEmailRouting(z.id);
  const dnsOk = await serviceDns(z.id);
  notice(
    "Deployed",
    `API: ${API_URL}\nMail: <name>@${DOMAIN}\nResend domain: ${resendStatus === "verified" ? "verified" : `${resendStatus} (verification is running; run again in a few minutes to check)`}\nService DNS records: ${dnsOk ? "set" : "NOT set yet (the API wasn't reachable); run again in a few minutes"}`,
  );
}

async function invite(n = "1", note = "") {
  const res = await fetch(`${API_URL}/v0/admin/invites`, {
    method: "POST",
    headers: { authorization: `Bearer ${ADMIN_SECRET}`, "content-type": "application/json" },
    body: JSON.stringify({ count: Number(n) || 1, ...(note ? { note } : {}) }),
  });
  const j = await res.json();
  if (!res.ok) fail(`Could not make invites: ${j.error?.message ?? res.status}`);
  notice("Invite codes (each works once)", j.invites.join("\n"));
}

async function status() {
  const acct = await account();
  const z = await zone(acct);
  const lines = [`Zone ${DOMAIN}: ${z.status}${z.status !== "active" ? ` (nameservers: ${z.name_servers.join(", ")})` : ""}`];
  if (z.status === "active") {
    const er = await cf("GET", `/zones/${z.id}/email/routing`).catch(() => null);
    lines.push(`Email Routing: ${er?.enabled ? "on" : "off"}`);
  }
  if (process.env.RESEND_API_KEY) {
    const d = (await resend("GET", "/domains")).data.find((x) => x.name === DOMAIN);
    lines.push(`Resend domain: ${d ? d.status : "not added"}`);
  }
  const h = await fetch(`${API_URL}/healthz`).then((r) => r.status).catch(() => "unreachable");
  lines.push(`API ${API_URL}: ${h}`);
  notice("Status", lines.join("\n"));
}

const [cmd, ...rest] = process.argv.slice(2);
const run = { deploy, invite, status }[cmd ?? ""];
if (!run) fail("Usage: setup.mjs deploy | invite [n] [note] | status");
await run(...rest).catch((e) => fail(e.message));
