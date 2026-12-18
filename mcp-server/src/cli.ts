#!/usr/bin/env node
/**
 * mailpact-mcp            start the MCP server on stdio (what MCP clients run)
 * mailpact-mcp init       make a signing key and a starter config for any address
 * mailpact-mcp signup     let the agent sign itself up for a hosted Mailpact email service
 * mailpact-mcp domain     show the DNS records and files to publish, and check DNS
 * mailpact-mcp pending    list things waiting for your approval
 * mailpact-mcp approve ID / deny ID
 * mailpact-mcp unstop ADDRESS   take an address off the stop list
 * mailpact-mcp log        show the send log
 *
 * Config: --config PATH, or MAILPACT_CONFIG, or ./mailpact.config.json
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { exportJWK, generateKeyPair } from "jose";
import { isAddrSpec } from "mailpact";
import { createMailbox, loadConfig, type MailpactConfig } from "./config.js";
import { createMailpactServer } from "./server.js";
import { signUpWithService } from "./service-signup.js";
import { checkDomain, domainSetup } from "./setup.js";
import { StateStore } from "./state.js";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 ? process.argv[i + 1] : undefined;
}

function configPath(): string {
  return resolve(arg("config") ?? process.env.MAILPACT_CONFIG ?? "mailpact.config.json");
}

const out = (s: string) => process.stdout.write(s + "\n");

async function init(): Promise<void> {
  const address = arg("address");
  const principal = arg("for");
  if (!address || !isAddrSpec(address) || !principal || !isAddrSpec(principal)) {
    out("Usage: mailpact-mcp init --address agent@yourdomain.example --for you@yourdomain.example [--config path]");
    process.exitCode = 1;
    return;
  }
  const path = configPath();
  if (existsSync(path)) {
    out(`${path} already exists; not overwriting it.`);
    process.exitCode = 1;
    return;
  }
  const dir = dirname(path);
  mkdirSync(join(dir, "keys"), { recursive: true, mode: 0o700 });
  const kid = `${address.split("@")[1]}-${new Date().toISOString().slice(0, 10)}`;
  const { privateKey } = await generateKeyPair("EdDSA", { crv: "Ed25519", extractable: true });
  const jwk = { ...(await exportJWK(privateKey)), kid, alg: "EdDSA" };
  const keyFile = join(dir, "keys", "mailpact-signing-key.json");
  writeFileSync(keyFile, JSON.stringify(jwk, null, 2) + "\n", { mode: 0o600 });
  const config: MailpactConfig = {
    address,
    principals: [principal],
    autonomy: "autonomous",
    signingKey: { file: "keys/mailpact-signing-key.json" },
    mailbox: {
      type: "smtp-imap",
      smtp: { host: "smtp.yourprovider.example", port: 465, secure: true, user: address, password: { env: "MAILPACT_SMTP_PASSWORD" } },
      imap: { host: "imap.yourprovider.example", port: 993, secure: true, user: address, password: { env: "MAILPACT_IMAP_PASSWORD" } },
    },
    receiving: { authservId: "mx.yourprovider.example" },
  };
  writeFileSync(path, JSON.stringify(config, null, 2) + "\n");
  out(`Wrote ${path} and a private signing key at ${keyFile} (keep it secret).`);
  out("Next: fill in your mail provider's SMTP/IMAP hosts, then run `mailpact-mcp domain` to see the DNS records to add.");
}

async function signup(): Promise<void> {
  const service = arg("service");
  const owner = arg("for");
  const name = arg("name");
  if (!service || !owner || !isAddrSpec(owner) || !name) {
    out("Usage: mailpact-mcp signup --service https://api.mail.example --name scheduler --for you@example.com [--display-name \"Scheduler\"] [--invite mps_invite_...] [--config path]");
    process.exitCode = 1;
    return;
  }
  const path = configPath();
  if (existsSync(path)) {
    out(`${path} already exists; not overwriting it.`);
    process.exitCode = 1;
    return;
  }
  out("Solving the service's sign-up puzzle (a few seconds)...");
  const r = await signUpWithService({ serviceUrl: service, ownerEmail: owner, localPart: name, ...(arg("display-name") ? { displayName: arg("display-name")! } : {}), ...(arg("invite") ? { invite: arg("invite")! } : {}) });
  const dir = dirname(path);
  mkdirSync(join(dir, "keys"), { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, "keys", "mailpact-signing-key.json"), JSON.stringify(r.privateJwk, null, 2) + "\n", { mode: 0o600 });
  writeFileSync(join(dir, "keys", "mailbox-token"), r.token + "\n", { mode: 0o600 });
  const config: MailpactConfig = {
    address: r.address,
    ...(arg("display-name") ? { name: arg("display-name")! } : {}),
    principals: [r.ownerEmail],
    autonomy: "autonomous",
    signingKey: { file: "keys/mailpact-signing-key.json" },
    mailbox: { type: "http-api", baseUrl: r.baseUrl, token: { file: "keys/mailbox-token" } },
    receiving: { authservId: r.authservId },
  };
  writeFileSync(path, JSON.stringify(config, null, 2) + "\n");
  out(`Signed up: ${r.address}`);
  out(`Wrote ${path}, the inbox token and a signing key under ${join(dir, "keys")} (keep them secret).`);
  out(`${r.ownerEmail} has been emailed a link. Until they confirm (by ${r.claimExpiresAt}), this agent can only email them, a few times a day.`);
}

async function domain(): Promise<void> {
  const config = loadConfig(configPath());
  const setup = domainSetup(config);
  out(`Domain: ${setup.domain}\n\nDNS records:`);
  for (const r of setup.records) out(`  ${r.type.padEnd(5)} ${r.name}\n        ${r.value}\n        (${r.why})`);
  out("\nFiles to serve over HTTPS:");
  for (const f of setup.files) out(`  ${f.url}\n${JSON.stringify(f.contents, null, 2).replace(/^/gm, "    ")}`);
  out("\nNotes:");
  for (const n of setup.notes) out(`  - ${n}`);
  out("\nWhat DNS has now:");
  for (const c of await checkDomain(setup.domain, {}, arg("dkim-selector"))) out(`  ${c.ok ? "ok     " : "missing"} ${c.name}: ${c.found ?? c.advice ?? ""}`);
}

function stateStore(): StateStore {
  return new StateStore(loadConfig(configPath()).stateDir);
}

async function main(): Promise<void> {
  const cmd = process.argv[2] && !process.argv[2].startsWith("--") ? process.argv[2] : "serve";
  switch (cmd) {
    case "serve": {
      const config = loadConfig(configPath());
      const server = createMailpactServer(config, { mailbox: createMailbox(config) });
      await server.connect(new StdioServerTransport());
      return;
    }
    case "init":
      return init();
    case "signup":
      return signup();
    case "domain":
      return domain();
    case "pending": {
      const pending = stateStore().approvals().filter((a) => a.status === "pending");
      if (!pending.length) out("Nothing is waiting for approval.");
      for (const a of pending) out(`${a.id}  (${a.kind}, ${a.createdAt})\n${a.summary.replace(/^/gm, "    ")}\n`);
      return;
    }
    case "approve":
    case "deny": {
      const id = process.argv[3];
      const s = stateStore();
      const a = id ? s.approval(id) : undefined;
      if (!a) {
        out(`No approval ${id ?? ""}. Run \`mailpact-mcp pending\` to list them.`);
        process.exitCode = 1;
        return;
      }
      if (a.status !== "pending") {
        out(`${a.id} is already ${a.status}.`);
        return;
      }
      out(a.summary);
      s.updateApproval(a.id, { status: cmd === "approve" ? "approved" : "denied", decidedAt: new Date().toISOString(), decidedBy: "cli" });
      out(`\n${a.id}: ${cmd === "approve" ? "approved" : "denied"}.`);
      return;
    }
    case "unstop": {
      const address = process.argv[3];
      if (!address) {
        out("Usage: mailpact-mcp unstop ADDRESS");
        process.exitCode = 1;
        return;
      }
      out(stateStore().remove(address) ? `${address} removed from the stop list.` : `${address} was not on the stop list.`);
      return;
    }
    case "demo": {
      const { runDemo } = await import("./demo.js");
      const r = await runDemo();
      if (!r.ok) process.exitCode = 1;
      return;
    }
    case "log":
      for (const e of stateStore().log()) out(`${e.at}  to ${e.to.join(", ")}  ${e.intentType ?? "(no intent)"}  ${e.reason}`);
      return;
    default:
      out("Commands: serve (default), demo, init, signup, domain, pending, approve ID, deny ID, unstop ADDRESS, log");
      process.exitCode = 1;
  }
}

main().catch((e) => {
  process.stderr.write(`mailpact-mcp: ${(e as Error).message}\n`);
  process.exit(1);
});
