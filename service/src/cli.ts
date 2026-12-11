#!/usr/bin/env node
/**
 * mailpact-service start              run the HTTP API and inbound SMTP server
 * mailpact-service dns                DNS records for the service's own domain
 * mailpact-service admin <command>    operator actions (see help)
 *
 * Settings come from environment variables (MPS_*); see README.md.
 */
import { configFromEnv } from "./config.js";
import { recordsFor } from "./dns.js";
import { startService } from "./app.js";
import { nodeService } from "./node.js";

const HELP = `mailpact-service: prototype email service for AI agents (Mailpact)

  start                       Run the HTTP API and the inbound SMTP server
  dns                         Show the DNS records the service's own domain needs
  admin invite [note]         Make a single-use invite code (sign-ups are invite-only by default)
  admin token <address>       Make a new token for an inbox (e.g. abuse@<domain>) and print it
  admin activate <account>    Mark an account's owner email as confirmed
  admin suspend <account>     Stop an account from doing anything
  admin resume <address>      Let a paused inbox send again
  admin reports               List abuse reports

Settings: MPS_DOMAIN, MPS_PUBLIC_URL, MPS_MAIL_HOST, MPS_HTTP_PORT, MPS_SMTP_PORT,
MPS_LISTEN, MPS_DATA_DIR, MPS_OUTBOUND (outbox|relay|none), MPS_RELAY_*, MPS_LIMIT_*,
MPS_SIGNUPS (invite|open), MPS_ADMIN_SECRET, MPS_INBOUND_SECRET, MPS_CUSTOM_DOMAINS (on|off).
See README.md.`;

async function main(argv: string[]): Promise<void> {
  const cfg = configFromEnv();
  const [cmd, sub, arg] = argv;
  if (cmd === "start") {
    const r = await startService(cfg);
    console.log(`${cfg.serviceName} is running`);
    console.log(`  HTTP API:      http://${cfg.listenHost}:${r.httpPort}   (public URL setting: ${cfg.publicBaseUrl})`);
    console.log(`  Inbound SMTP:  ${cfg.listenHost}:${r.smtpPort}   (mail host: ${cfg.mailHost})`);
    console.log(`  Mail domain:   ${cfg.serviceDomain}`);
    console.log(`  Outbound:      ${r.service.transport.kind}${cfg.outbound.type === "outbox" ? ` (outside mail is saved in ${cfg.dataDir}/outbox, never sent)` : ""}`);
    console.log(`  Data:          ${cfg.dataDir}`);
    const shutdown = () => void r.stop().then(() => process.exit(0));
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    return;
  }
  if (cmd === "dns") {
    const svc = nodeService(cfg);
    const d = svc.store.domain(cfg.serviceDomain)!;
    for (const r of recordsFor(cfg, d)) console.log(`${r.type}\t${r.name}\t${r.priority !== undefined ? `${r.priority} ` : ""}${r.value}\n\t(${r.purpose}${r.required ? ", required" : ""})`);
    console.log(`A/AAAA\t${cfg.mailHost}\t<this server's public IP address>\n\t(where the MX points)`);
    svc.close();
    return;
  }
  if (cmd === "admin") {
    const svc = nodeService(cfg);
    try {
      if (sub === "invite") console.log(svc.createInvite(arg));
      else if (sub === "token" && arg) console.log(svc.operatorToken(arg));
      else if (sub === "activate" && arg) svc.activateAccount(arg);
      else if (sub === "suspend" && arg) svc.suspendAccount(arg);
      else if (sub === "resume" && arg) svc.resumeInbox(arg);
      else if (sub === "reports") console.log(JSON.stringify(svc.store.reports(), null, 2));
      else console.log(HELP);
    } finally {
      svc.close();
    }
    return;
  }
  console.log(HELP);
}

main(process.argv.slice(2)).catch((e: Error) => {
  console.error(e.message);
  process.exit(1);
});
