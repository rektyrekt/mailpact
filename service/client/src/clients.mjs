// Finds the AI apps installed on this computer and adds the CarrierBots MCP
// server to each one's config. Only touches apps whose folder already exists,
// keeps a backup of any file it changes, and never rewrites a file it can't parse.
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const SERVER_NAME = "carrierbots";

/**
 * What `npx` should fetch. The setup command is served from the homepage as a
 * self-contained npm tarball, so it needs no npm registry account. Once it is
 * on the registry, CARRIERBOTS_PACKAGE=carrierbots (or a new default) switches to it.
 */
/* global __CARRIERBOTS_VERSION__ */
// Set by scripts/build-tarball.mjs. npx never re-downloads a URL it has seen, so a
// released build names its own URL (cli-<version>.tgz) for the apps to run.
const BUILD_VERSION = typeof __CARRIERBOTS_VERSION__ === "string" ? __CARRIERBOTS_VERSION__ : "";
export const PACKAGE_SPEC = process.env.CARRIERBOTS_PACKAGE ?? (BUILD_VERSION ? `https://carrierbots.com/cli-${BUILD_VERSION}.tgz` : "https://carrierbots.com/cli.tgz");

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

/**
 * Claude Desktop on Windows is an MSIX package (from the Store or the direct
 * download), and Windows can give it a private copy of its settings folder.
 * Depending on the version it reads one of these instead of %APPDATA%\Claude:
 *   %LOCALAPPDATA%\Packages\<family>\LocalCache\Roaming\Claude
 *   %LOCALAPPDATA%\Claude-Data\<family, lowercase>
 * We can't tell which one the running app reads, so we write to each one that
 * exists. All get the same entry, and other servers in them are kept.
 */
export function claudeDesktopWindowsFiles({ home, env = process.env }) {
  const local = env.LOCALAPPDATA ?? join(home, "AppData", "Local");
  const name = "claude_desktop_config.json";
  const family = /^(Claude|AnthropicPBC\.Claude)_[a-z0-9]+$/i;
  const list = (dir) => {
    try {
      return readdirSync(dir).filter((n) => family.test(n));
    } catch {
      return [];
    }
  };
  const files = [];
  for (const f of list(join(local, "Packages"))) {
    const dir = join(local, "Packages", f, "LocalCache", "Roaming", "Claude");
    if (existsSync(dir)) files.push(join(dir, name));
  }
  for (const f of list(join(local, "Claude-Data"))) files.push(join(local, "Claude-Data", f, name));
  return files;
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
export function addToClaudeCode(entry, run = spawnSync, platform = process.platform) {
  // Windows needs a shell to find claude.cmd. Node warns (DEP0190) when arguments
  // go to a shell separately, so there we pass one command line. Every part is our
  // own constant (no user input), and anything unusual is quoted anyway.
  const claude = (args) => {
    if (platform !== "win32") return run("claude", args, { encoding: "utf8" });
    const line = ["claude", ...args].map((a) => (/^[\w@%+=:,./\\-]+$/.test(a) ? a : `"${a.replace(/"/g, '\\"')}"`)).join(" ");
    return run(line, undefined, { encoding: "utf8", shell: true });
  };
  const probe = claude(["--version"]);
  if (probe.error || probe.status !== 0) return { status: "absent" };
  claude(["mcp", "remove", SERVER_NAME, "--scope", "user"]);
  const envFlags = Object.entries(entry.env ?? {}).flatMap(([k, v]) => ["-e", `${k}=${v}`]);
  const r = claude(["mcp", "add", SERVER_NAME, "--scope", "user", ...envFlags, "--", entry.command, ...entry.args]);
  if (r.error || r.status !== 0) return { status: "skipped", why: (r.stderr || r.stdout || "the claude command failed").trim().split("\n")[0] };
  return { status: "added" };
}

/** Adds the server to every app found. `only` limits it to some app ids. */
export function addToClients({ home, platform = process.platform, env = process.env, only, run }) {
  // Someone who keeps their agents somewhere else (CARRIERBOTS_HOME) needs the apps to look there too.
  const entry = { ...serverCommand(platform), ...(env.CARRIERBOTS_HOME ? { env: { CARRIERBOTS_HOME: env.CARRIERBOTS_HOME } } : {}) };
  const results = [];
  const want = (id) => !only || only.includes(id);
  if (want("claude-code")) results.push({ id: "claude-code", label: "Claude Code", restart: "Start a new Claude Code session.", ...addToClaudeCode(entry, run, platform) });
  for (const c of jsonClients({ home, platform, env })) {
    if (!want(c.id)) continue;
    const r = addToJsonConfig(c, entry);
    if (c.id === "claude-desktop" && platform === "win32") {
      // A new private copy starts as a copy of the usual file, so no server already set up disappears.
      for (const file of claudeDesktopWindowsFiles({ home, env })) {
        if (!existsSync(file) && existsSync(c.file)) {
          try {
            JSON.parse(readFileSync(c.file, "utf8"));
            copyFileSync(c.file, file);
          } catch {
            // Not plain JSON: start the private copy empty instead.
          }
        }
        const extra = addToJsonConfig({ ...c, file }, entry);
        if (extra.status === "added" || extra.status === "updated") {
          if (r.status === "absent") Object.assign(r, extra);
        } else if (extra.status === "skipped" && r.status === "absent") Object.assign(r, extra);
      }
    }
    results.push({ id: c.id, label: c.label, file: c.file, restart: c.restart, ...r });
  }
  return results;
}
