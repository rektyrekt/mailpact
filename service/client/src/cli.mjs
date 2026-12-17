// carrierbots setup        sign an agent up and add it to your AI apps
// carrierbots mcp          start the MCP server (what your AI apps run)
// carrierbots apps         add the server to your AI apps again
// carrierbots use NAME     choose which agent the apps start
// carrierbots list         show the agents on this computer
//
// Sends nothing anywhere except the CarrierBots API during setup. No tracking.
import { readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { PACKAGE_SPEC, addToClients } from "./clients.mjs";
import { DEFAULT_SERVICE, configPathFor, readSettings, resolveConfig, root, saveAgent, setDefault } from "./agents.mjs";

const CMD = `npx -y ${PACKAGE_SPEC}`;
const HELP = `CarrierBots: an email address for your AI agent.

  ${CMD} setup     Sign up an agent and add it to Claude, Cursor, VS Code, Windsurf
  ${CMD} mcp       Start the MCP server (your AI apps run this for you)
  ${CMD} apps      Add the server to your AI apps again
  ${CMD} use NAME  Choose which of your agents the apps start
  ${CMD} list      Show the agents set up on this computer
  ${CMD} pending   Show emails waiting for your OK
  ${CMD} approve ID / deny ID   Let a held email go out, or refuse it
  ${CMD} unstop ADDRESS         Let your agent email someone it was told to stop emailing

Setup options:
  --name NAME          the part before @carrierbots.com
  --for EMAIL          your email; you get a link to confirm the agent is yours
  --invite CODE        your invite code
  --display-name TEXT  how the agent's name shows in inboxes
  --no-apps            don't change any app's settings
  --only a,b           only these apps: claude-code, claude-desktop, cursor, vscode, windsurf, devin-desktop

Your agent's keys stay in ${join("~", ".carrierbots")}. More at https://carrierbots.com`;

let write = (s) => process.stdout.write(s);
const out = (s = "") => write(s + "\n");

function flags(argv) {
  const f = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) f._.push(a);
    else if (a.startsWith("--no-")) f[a.slice(5)] = false;
    else if (argv[i + 1] !== undefined && !argv[i + 1].startsWith("--")) f[a.slice(2)] = argv[++i];
    else f[a.slice(2)] = true;
  }
  return f;
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const NAME = /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/;

async function ask(rl, question, check, hint) {
  for (;;) {
    const v = (await rl.question(question)).trim();
    if (check(v)) return v;
    out(hint);
  }
}

async function setup(f, env) {
  const service = (typeof f.service === "string" ? f.service : env.CARRIERBOTS_API) ?? DEFAULT_SERVICE;
  let { name, for: owner, invite } = f;
  // Ask for an invite code only while the service is invite-only.
  let inviteOnly = true;
  try {
    const info = await (await fetch(`${service.replace(/\/+$/, "")}/`, { redirect: "error" })).json();
    inviteOnly = info?.signups !== "open";
  } catch {}
  const interactive = process.stdin.isTTY && (!name || !owner);
  if (interactive) {
    out("Let's give your agent an email address.");
    out("");
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      if (!name) name = (await ask(rl, "Name before @carrierbots.com (for example: scheduler): ", (v) => NAME.test(v.toLowerCase()), "Use letters, numbers, dots, dashes or underscores.")).toLowerCase();
      if (!owner) owner = await ask(rl, "Your email (we'll send you a link to confirm): ", (v) => EMAIL.test(v), "That doesn't look like an email address.");
      if (invite === undefined && inviteOnly) invite = (await rl.question("Invite code (press Enter if you don't have one): ")).trim() || undefined;
    } finally {
      rl.close();
    }
  }
  if (typeof name !== "string" || !NAME.test(name.toLowerCase()) || typeof owner !== "string" || !EMAIL.test(owner)) {
    out(`Usage: ${CMD} setup --name scheduler --for you@example.com [--invite CODE]`);
    process.exitCode = 1;
    return;
  }
  name = name.toLowerCase();

  const { signUpWithService } = await import("mailpact-mcp");
  out("\nBy signing up you agree to the terms (https://carrierbots.com/terms) and privacy policy (https://carrierbots.com/privacy).");
  out("Signing up (solving a small puzzle that keeps out spam bots, a few seconds)...");
  let r;
  try {
    r = await signUpWithService({
      serviceUrl: service,
      ownerEmail: owner,
      localPart: name,
      ...(typeof f["display-name"] === "string" ? { displayName: f["display-name"] } : {}),
      ...(typeof invite === "string" && invite ? { invite } : {}),
    });
  } catch (e) {
    const m = String(e?.message ?? e);
    out(`\nSign-up didn't work: ${m}`);
    if (/invite/i.test(m)) out("CarrierBots is invite-only for now. Join the waitlist at https://carrierbots.com and we'll email you a code.");
    process.exitCode = 1;
    return;
  }
  const saved = saveAgent(r, { displayName: typeof f["display-name"] === "string" ? f["display-name"] : undefined }, env);
  out(`\nYour agent's address: ${r.address}`);
  out(`Saved its settings and keys in ${saved.dir} (only your user can read them).`);

  if (f.apps !== false) {
    const only = typeof f.only === "string" ? f.only.split(",").map((s) => s.trim()) : undefined;
    reportApps(addToClients({ home: homedir(), env, only }));
  }
  out(`\nOne more step: check ${r.ownerEmail} for our email and click the link.`);
  out(`Until you do (by ${r.claimExpiresAt}), your agent can only email you, a few times a day.`);
  out("Then ask your agent something like: \"Send me a test email from your new address.\"");
}

function reportApps(results) {
  const done = results.filter((x) => x.status === "added" || x.status === "updated");
  const skipped = results.filter((x) => x.status === "skipped");
  if (done.length) {
    out("\nAdded CarrierBots to:");
    for (const x of done) out(`  ✓ ${x.label}. ${x.restart}`);
  }
  for (const x of skipped) out(`  ! ${x.label}: ${x.why}. See https://carrierbots.com/#setup to add it by hand.`);
  if (!done.length && !skipped.length) out("\nWe didn't find Claude, Cursor, VS Code or Windsurf here. See https://carrierbots.com/#setup to add it to your app.");
}

async function mcp(f, env) {
  const path = resolveConfig(typeof f.agent === "string" ? f.agent : undefined, env);
  if (!path) {
    process.stderr.write(`CarrierBots isn't set up on this computer yet. Run \`${CMD} setup\` in a terminal, then restart this app.\n`);
    process.exitCode = 1;
    return;
  }
  const { createMailpactServer, createMailbox, loadConfig } = await import("mailpact-mcp");
  const { StdioServerTransport } = await import("@modelcontextprotocol/sdk/server/stdio.js");
  const config = loadConfig(path);
  const server = createMailpactServer(config, { mailbox: createMailbox(config), approveCommand: CMD });
  await server.connect(new StdioServerTransport());
}

// Emails the safety check held for a person's OK. Apps that can ask you show a question instead.
async function approvals(cmd, f, env) {
  const path = resolveConfig(typeof f.agent === "string" ? f.agent : undefined, env);
  if (!path) {
    out(`CarrierBots isn't set up on this computer yet. Run \`${CMD} setup\`.`);
    process.exitCode = 1;
    return;
  }
  const { StateStore, loadConfig } = await import("mailpact-mcp");
  const store = new StateStore(loadConfig(path).stateDir);
  if (cmd === "unstop") {
    const address = f._[1];
    if (!address) {
      out(`Usage: ${CMD} unstop ADDRESS`);
      process.exitCode = 1;
      return;
    }
    return out(
      store.remove(address)
        ? `${address} is off your agent's stop list. If they replied STOP themselves, the service still won't send to them.`
        : `${address} wasn't on your agent's stop list.`,
    );
  }
  if (cmd === "pending") {
    const waiting = store.approvals().filter((a) => a.status === "pending");
    if (!waiting.length) return out("Nothing is waiting for your OK.");
    for (const a of waiting) out(`${a.id}  (${a.createdAt})\n${a.summary.replace(/^/gm, "    ")}\n`);
    return out(`To let one go out: ${CMD} approve ID   To refuse it: ${CMD} deny ID`);
  }
  const id = f._[1];
  const a = id ? store.approval(id) : undefined;
  if (!a) {
    out(`Nothing waiting with the id ${id ?? "(none given)"}. Run \`${CMD} pending\` to see what is.`);
    process.exitCode = 1;
    return;
  }
  if (a.status !== "pending") return out(`${a.id} was already ${a.status}.`);
  out(a.summary);
  store.updateApproval(a.id, { status: cmd === "approve" ? "approved" : "denied", decidedAt: new Date().toISOString(), decidedBy: "cli" });
  out(cmd === "approve" ? `\nApproved. Tell your agent; it sends exactly this email and nothing else.` : `\nRefused. Your agent won't send it.`);
}

function agents(env) {
  try {
    return readdirSync(join(root(env), "agents"));
  } catch {
    return [];
  }
}

export async function main(argv, env = process.env, io) {
  if (io?.write) write = io.write;
  const f = flags(argv);
  const cmd = f._[0] ?? "help";
  switch (cmd) {
    case "setup":
      return setup(f, env);
    case "mcp":
      return mcp(f, env);
    case "pending":
    case "approve":
    case "deny":
    case "unstop":
      return approvals(cmd, f, env);
    case "apps":
      return reportApps(addToClients({ home: homedir(), env, only: typeof f.only === "string" ? f.only.split(",") : undefined }));
    case "use": {
      const name = f._[1];
      if (!name || !agents(env).includes(name)) {
        out(`No agent called ${name ?? "(none given)"}. Yours: ${agents(env).join(", ") || "none yet"}.`);
        process.exitCode = 1;
        return;
      }
      setDefault(name, env);
      return out(`Your apps will now start ${name}. Restart them to switch.`);
    }
    case "list": {
      const list = agents(env);
      if (!list.length) return out(`No agents yet. Run \`${CMD} setup\`.`);
      const def = readSettings(env).default;
      for (const a of list) out(`${a === def ? "* " : "  "}${a}  (${configPathFor(a, env)})`);
      return;
    }
    default:
      return out(HELP);
  }
}
