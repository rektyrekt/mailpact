// Where CarrierBots keeps each agent's settings on this computer:
//   ~/.carrierbots/settings.json              which agent the apps start
//   ~/.carrierbots/agents/<name>/mailpact.config.json
//   ~/.carrierbots/agents/<name>/keys/...     inbox token + signing key (secret)
// Folders are 0700 and secret files 0600, so other users on the machine can't read them.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const DEFAULT_SERVICE = "https://api.carrierbots.com";

export function root(env = process.env) {
  return env.CARRIERBOTS_HOME ?? join(homedir(), ".carrierbots");
}

function privateDir(p) {
  mkdirSync(p, { recursive: true, mode: 0o700 });
  try {
    chmodSync(p, 0o700);
  } catch {}
}

function secretFile(p, text) {
  writeFileSync(p, text, { mode: 0o600 });
  try {
    chmodSync(p, 0o600);
  } catch {}
}

export function agentDir(name, env) {
  return join(root(env), "agents", name);
}

export function configPathFor(name, env) {
  return join(agentDir(name, env), "mailpact.config.json");
}

/** Saves what the service gave us. The token and private key only ever go to files. */
export function saveAgent(r, { displayName } = {}, env) {
  const name = r.address.split("@")[0];
  const dir = agentDir(name, env);
  privateDir(root(env));
  privateDir(join(root(env), "agents"));
  privateDir(dir);
  privateDir(join(dir, "keys"));
  secretFile(join(dir, "keys", "mailpact-signing-key.json"), JSON.stringify(r.privateJwk, null, 2) + "\n");
  secretFile(join(dir, "keys", "mailbox-token"), r.token + "\n");
  const config = {
    address: r.address,
    ...(displayName ? { name: displayName } : {}),
    principals: [r.ownerEmail],
    autonomy: "autonomous",
    signingKey: { file: "keys/mailpact-signing-key.json" },
    mailbox: { type: "http-api", baseUrl: r.baseUrl, token: { file: "keys/mailbox-token" } },
    receiving: { authservId: r.authservId },
  };
  secretFile(configPathFor(name, env), JSON.stringify(config, null, 2) + "\n");
  setDefault(name, env);
  return { name, dir, configPath: configPathFor(name, env) };
}

export function readSettings(env) {
  const p = join(root(env), "settings.json");
  if (!existsSync(p)) return {};
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return {};
  }
}

export function setDefault(name, env) {
  privateDir(root(env));
  secretFile(join(root(env), "settings.json"), JSON.stringify({ ...readSettings(env), default: name }, null, 2) + "\n");
}

/** The config file `carrierbots mcp` should start: --agent NAME, else the default. */
export function resolveConfig(name, env) {
  const pick = name ?? readSettings(env).default;
  if (!pick) return undefined;
  const p = configPathFor(pick, env);
  return existsSync(p) ? p : undefined;
}
