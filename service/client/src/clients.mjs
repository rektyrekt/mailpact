// Finds the AI apps installed on this computer and adds the CarrierBots MCP
// server to each one's config. Only touches apps whose folder already exists,
// keeps a backup of any file it changes, and never rewrites a file it can't parse.
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const SERVER_NAME = "carrierbots";

/**
 * What `npx` should fetch. The setup command is served from the homepage as a
 * self-contained npm tarball, so it needs no npm registry account. Once it is
 * on the registry, CARRIERBOTS_PACKAGE=carrierbots (or a new default) switches to it.
 */
export const PACKAGE_SPEC = process.env.CARRIERBOTS_PACKAGE ?? "https://carrierbots.com/cli.tgz";

/** The command an app runs to start the server. Windows apps need cmd /c to find npx. */
export function serverCommand(platform = process.platform) {
  const args = ["-y", PACKAGE_SPEC, "mcp"];
  return platform === "win32" ? { command: "cmd", args: ["/c", "npx", ...args] } : { command: "npx", args };
}

/** The JSON-config apps we know, with where their config lives on this platform. */
export function jsonClients({ home, platform = process.platform, env = process.env }) {
  const appData = env.APPDATA ?? join(home, "AppData", "Roaming");
  const xdg = env.XDG_CONFIG_HOME ?? join(home, ".config");
  const appSupport = join(home, "Library", "Application Support");
  const byOs = (mac, win, linux) => (platform === "darwin" ? mac : platform === "win32" ? win : linux);
  return [
    {
      id: "claude-desktop",
      label: "Claude Desktop",
      file: byOs(join(appSupport, "Claude", "claude_desktop_config.json"), join(appData, "Claude", "claude_desktop_config.json"), join(xdg, "Claude", "claude_desktop_config.json")),
      key: "mcpServers",
      restart: "Quit and reopen Claude Desktop.",
    },
    {
      id: "cursor",
      label: "Cursor",
      file: join(home, ".cursor", "mcp.json"),
      key: "mcpServers",
      restart: "Cursor picks it up in Settings → MCP (you may need to switch it on).",
    },
    {
      id: "vscode",
      label: "VS Code",
      file: byOs(join(appSupport, "Code", "User", "mcp.json"), join(appData, "Code", "User", "mcp.json"), join(xdg, "Code", "User", "mcp.json")),
      key: "servers",
      stdioType: true,
      restart: "In VS Code, open Copilot Chat in agent mode; the server starts when needed.",
    },
    {
      id: "windsurf",
      label: "Windsurf",
      file: join(home, ".codeium", "windsurf", "mcp_config.json"),
      key: "mcpServers",
      restart: "Refresh the MCP list in Windsurf's Cascade panel.",
    },
    {
      id: "devin-desktop",
      label: "Devin Desktop (Windsurf)",
      file: platform === "win32" ? join(appData, "devin", "mcp_config.json") : join(xdg, "devin", "mcp_config.json"),
      key: "mcpServers",
      restart: "Refresh the MCP list in Devin Desktop.",
    },
  ];
}

/** Adds (or updates) our entry in one JSON config. Returns what happened, in words. */
export function addToJsonConfig(client, entry) {
  const dir = dirname(client.file);
  if (!existsSync(dir)) return { status: "absent" };
  let doc = {};
  if (existsSync(client.file)) {
    const text = readFileSync(client.file, "utf8");
    if (text.trim()) {
      try {
        doc = JSON.parse(text);
      } catch {
        return { status: "skipped", why: `${client.file} isn't plain JSON (maybe it has comments), so we left it alone` };
      }
      if (typeof doc !== "object" || doc === null || Array.isArray(doc)) return { status: "skipped", why: `${client.file} has an unexpected shape` };
    }
    copyFileSync(client.file, `${client.file}.bak`);
  }
  const servers = typeof doc[client.key] === "object" && doc[client.key] !== null ? doc[client.key] : {};
  const value = client.stdioType ? { type: "stdio", ...entry } : { ...entry };
  const had = SERVER_NAME in servers;
  doc[client.key] = { ...servers, [SERVER_NAME]: value };
  mkdirSync(dir, { recursive: true });
  writeFileSync(client.file, JSON.stringify(doc, null, 2) + "\n");
  return { status: had ? "updated" : "added" };
}

/** Claude Code: use its own command, so we never edit ~/.claude.json by hand. */
export function addToClaudeCode(entry, run = spawnSync) {
  const opts = { encoding: "utf8", shell: process.platform === "win32" };
  const probe = run("claude", ["--version"], opts);
  if (probe.error || probe.status !== 0) return { status: "absent" };
  run("claude", ["mcp", "remove", SERVER_NAME, "--scope", "user"], opts);
  const r = run("claude", ["mcp", "add", SERVER_NAME, "--scope", "user", "--", entry.command, ...entry.args], opts);
  if (r.error || r.status !== 0) return { status: "skipped", why: (r.stderr || r.stdout || "the claude command failed").trim().split("\n")[0] };
  return { status: "added" };
}

/** Adds the server to every app found. `only` limits it to some app ids. */
export function addToClients({ home, platform = process.platform, env = process.env, only, run }) {
  const entry = serverCommand(platform);
  const results = [];
  const want = (id) => !only || only.includes(id);
  if (want("claude-code")) results.push({ id: "claude-code", label: "Claude Code", restart: "Start a new Claude Code session.", ...addToClaudeCode(entry, run) });
  for (const c of jsonClients({ home, platform, env })) if (want(c.id)) results.push({ id: c.id, label: c.label, file: c.file, restart: c.restart, ...addToJsonConfig(c, entry) });
  return results;
}
