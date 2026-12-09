#!/usr/bin/env node
/**
 * Live test against a real mail server, safely.
 *
 * Creates a free Ethereal test inbox (https://ethereal.email: real SMTP and
 * IMAP servers that catch mail and never deliver it to anyone), starts the
 * Mailpact MCP server against it exactly as an AI app would, and runs through
 * the tools: send, approval, read, STOP handling, send log.
 *
 * Usage (from mcp-server/, after `npm run build`):
 *   node scripts/live-test-ethereal.mjs [work-folder]
 *
 * The work folder (default ./live-test) keeps the test inbox's login, the
 * config and the server state, so running again reuses the same inbox.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ImapFlow } from "imapflow";
import { exportJWK, generateKeyPair } from "jose";
import nodemailer from "nodemailer";

const here = dirname(fileURLToPath(import.meta.url));
const cli = join(here, "..", "dist", "cli.js");
const work = resolve(process.argv[2] ?? "live-test");
mkdirSync(work, { recursive: true });

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

// 1. A test inbox -----------------------------------------------------------
const accountFile = join(work, "ethereal-account.json");
let account;
if (existsSync(accountFile)) {
  account = JSON.parse(readFileSync(accountFile, "utf8"));
  console.log(`Reusing test inbox ${account.user}`);
} else {
  account = await nodemailer.createTestAccount();
  writeFileSync(accountFile, JSON.stringify(account, null, 2));
  console.log(`Created test inbox ${account.user}`);
}

// 2. A signing key and config ------------------------------------------------
const keyFile = join(work, "signing-key.json");
if (!existsSync(keyFile)) {
  const { privateKey } = await generateKeyPair("EdDSA", { crv: "Ed25519", extractable: true });
  writeFileSync(keyFile, JSON.stringify({ ...(await exportJWK(privateKey)), kid: "live-test-1", alg: "EdDSA" }), { mode: 0o600 });
}
const configFile = join(work, "mailpact.config.json");
writeFileSync(
  configFile,
  JSON.stringify(
    {
      address: account.user,
      name: "Mailpact Test Agent",
      principals: [{ name: "Test Owner", address: account.user }],
      autonomy: "autonomous",
      signingKey: { file: "signing-key.json" },
      mailbox: {
        type: "smtp-imap",
        smtp: { host: account.smtp.host, port: account.smtp.port, secure: account.smtp.secure, user: account.user, password: account.pass },
        imap: { host: account.imap.host, port: account.imap.port, secure: account.imap.secure, user: account.user, password: account.pass },
      },
      stateDir: "state",
    },
    null,
    2,
  ),
);

// 3. Start the MCP server the way an AI app does -----------------------------
const client = new Client({ name: "live-test", version: "0" });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [cli, "--config", configFile], stderr: "inherit" }));
async function call(name, args = {}) {
  const r = await client.callTool({ name, arguments: args });
  const text = r.content?.[0]?.text ?? "";
  try {
    return { data: JSON.parse(text), isError: Boolean(r.isError) };
  } catch {
    return { data: text, isError: Boolean(r.isError) };
  }
}

try {
  const id = await call("mailpact_identity");
  check("server starts and knows its address", id.data.address === account.user, id.data.address);

  const rcpt = await call("mailpact_check_recipient", { address: account.user });
  check("discovery runs on a real domain (ethereal.email has no Mailpact record, so: person)", rcpt.data.mode === "human", rcpt.data.mode);

  const stamp = new Date().toISOString();
  const sent = await call("mailpact_send", {
    to: [account.user],
    subject: `Mailpact live test ${stamp}`,
    text: "Hello! This is a test message sent by an AI agent through the Mailpact MCP server.",
    reason: "Live test of sending through a real SMTP server.",
  });
  check("sends a real email over SMTP", sent.data.sent === true && sent.data.accepted?.length === 1, sent.data.message_id ?? JSON.stringify(sent.data));

  const held = await call("mailpact_send", {
    to: [account.user],
    subject: `Invoice test ${stamp}`,
    text: "Please pay invoice 42 for 10 USD.",
    reason: "Live test of the human-approval hold.",
  });
  check("holds a money-related email for a person's approval", held.data.needs_approval === true, held.data.approval_id);
  // Play the person: approve from the command line, like `mailpact-mcp approve <id>`.
  const { execFileSync } = await import("node:child_process");
  execFileSync(process.execPath, [cli, "approve", held.data.approval_id, "--config", configFile], { stdio: "ignore" });
  const approved = await call("mailpact_send_approved", { approval_id: held.data.approval_id });
  check("sends it once approved, marked human-approved", approved.data.sent === true && approved.data.autonomy === "human-approved");

  // Ethereal keeps sent mail in the same inbox, so the agent can read its own message back.
  let mine;
  for (let i = 0; i < 10 && !mine; i++) {
    const inbox = await call("mailpact_list_inbox", { limit: 20, unread_only: false });
    mine = inbox.data.messages?.find((m) => m.subject === `Mailpact live test ${stamp}`);
    if (!mine) await new Promise((r) => setTimeout(r, 2000));
  }
  check("lists the inbox over IMAP", Boolean(mine), mine?.id);
  if (mine) {
    const read = await call("mailpact_read", { message_id: mine.id });
    check("the message carries the AI disclosure headers", read.data.sent_by_ai_agent === true && read.data.mailpact_level === "disclose", read.data.mailpact_level);
    check("the body is handed over as untrusted content", String(read.data.body).includes("BEGIN UNTRUSTED EMAIL CONTENT"));
    check("the body has the disclosure line", String(read.data.body).includes("Sent by an AI agent on behalf of Test Owner"));
  }

  // A person replies STOP. Ethereal never delivers between inboxes, so put the reply straight into the inbox.
  const imap = new ImapFlow({ host: account.imap.host, port: account.imap.port, secure: account.imap.secure, auth: { user: account.user, pass: account.pass }, logger: false });
  await imap.connect();
  const stopSubject = `Re: Mailpact live test ${stamp}`;
  await imap.append(
    "INBOX",
    `From: Pat Person <pat@example.com>\r\nTo: ${account.user}\r\nSubject: ${stopSubject}\r\nDate: ${new Date().toUTCString()}\r\nMessage-ID: <stop-${Date.now()}@example.com>\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nSTOP\r\n`,
  );
  await imap.logout();
  const inbox2 = await call("mailpact_list_inbox", { limit: 20, unread_only: false });
  const stopMsg = inbox2.data.messages?.find((m) => m.subject === stopSubject);
  const stopRead = stopMsg ? await call("mailpact_read", { message_id: stopMsg.id }) : { data: {} };
  check("recognizes a person's STOP reply", stopRead.data.action === "stop");
  const blocked = await call("mailpact_send", { to: ["pat@example.com"], subject: "One more thing", text: "Hi again", reason: "Should be refused." });
  check("refuses to email someone who said STOP", blocked.isError === true);

  const log = await call("mailpact_send_log", {});
  check("keeps a send log with reasons", log.data.entries?.length >= 2 && Boolean(log.data.entries[0].reason));
} finally {
  await client.close();
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed} of ${results.length} checks passed.`);
console.log(`See the emails in a browser: https://ethereal.email/login  (user ${account.user}, password ${account.pass}; a throwaway test inbox)`);
process.exitCode = failed ? 1 : 0;
