import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { addToClients, addToJsonConfig, jsonClients, serverCommand } from "../src/clients.mjs";
import { resolveConfig, saveAgent } from "../src/agents.mjs";
import { main } from "../src/cli.mjs";

const tmp = () => mkdtempSync(join(tmpdir(), "cb-"));
const noClaude = () => ({ error: new Error("not found"), status: null });

test("adds the server only to apps that are installed, keeping other servers", () => {
  const home = tmp();
  mkdirSync(join(home, ".cursor"));
  writeFileSync(join(home, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { other: { command: "x" } } }));
  mkdirSync(join(home, ".config", "Code", "User"), { recursive: true });
  const r = addToClients({ home, platform: "linux", env: {}, run: noClaude });
  const by = Object.fromEntries(r.map((x) => [x.id, x.status]));
  assert.equal(by["claude-code"], "absent");
  assert.equal(by.cursor, "added");
  assert.equal(by.vscode, "added");
  assert.equal(by.windsurf, "absent");
  const cursor = JSON.parse(readFileSync(join(home, ".cursor", "mcp.json"), "utf8"));
  assert.deepEqual(cursor.mcpServers.other, { command: "x" });
  assert.deepEqual(cursor.mcpServers.carrierbots, { command: "npx", args: ["-y", "https://carrierbots.com/cli.tgz", "mcp"] });
  assert.ok(readFileSync(join(home, ".cursor", "mcp.json.bak"), "utf8").includes("other"));
  const vsc = JSON.parse(readFileSync(join(home, ".config", "Code", "User", "mcp.json"), "utf8"));
  assert.equal(vsc.servers.carrierbots.type, "stdio");
});

test("never rewrites a config it can't parse", () => {
  const home = tmp();
  mkdirSync(join(home, ".cursor"));
  const file = join(home, ".cursor", "mcp.json");
  writeFileSync(file, "{ // comment\n}");
  const [cursor] = jsonClients({ home, platform: "linux", env: {} }).filter((c) => c.id === "cursor");
  assert.equal(addToJsonConfig(cursor, serverCommand("linux")).status, "skipped");
  assert.equal(readFileSync(file, "utf8"), "{ // comment\n}");
});

test("Windows uses cmd /c and the APPDATA paths", () => {
  assert.deepEqual(serverCommand("win32"), { command: "cmd", args: ["/c", "npx", "-y", "https://carrierbots.com/cli.tgz", "mcp"] });
  const desk = jsonClients({ home: "C:\\Users\\a", platform: "win32", env: { APPDATA: "C:\\Users\\a\\AppData\\Roaming" } }).find((c) => c.id === "claude-desktop");
  assert.match(desk.file, /Roaming.Claude.claude_desktop_config\.json$/);
});

test("Claude Code is added with its own command, at user scope", () => {
  const calls = [];
  const run = (cmd, args) => (calls.push([cmd, ...args].join(" ")), { status: 0, stdout: "" });
  const r = addToClients({ home: tmp(), platform: "darwin", env: {}, only: ["claude-code"], run });
  assert.equal(r[0].status, "added");
  assert.ok(calls.includes("claude mcp add carrierbots --scope user -- npx -y https://carrierbots.com/cli.tgz mcp"));
});

test("saves secrets with private permissions and picks the default agent", () => {
  const env = { CARRIERBOTS_HOME: join(tmp(), ".carrierbots") };
  const saved = saveAgent({ address: "sched@carrierbots.com", token: "mps_inbox_SECRET", ownerEmail: "me@example.com", baseUrl: "https://api.carrierbots.com", authservId: "carrierbots.com", privateJwk: { kty: "OKP", d: "x", kid: "k" } }, {}, env);
  assert.equal(resolveConfig(undefined, env), saved.configPath);
  if (process.platform !== "win32") {
    assert.equal(statSync(join(saved.dir, "keys", "mailbox-token")).mode & 0o777, 0o600);
    assert.equal(statSync(saved.configPath).mode & 0o777, 0o600);
    assert.equal(statSync(saved.dir).mode & 0o777, 0o700);
  }
  const cfg = JSON.parse(readFileSync(saved.configPath, "utf8"));
  assert.deepEqual(cfg.mailbox.token, { file: "keys/mailbox-token" });
});

test("setup signs up, saves the agent and never prints the token", async () => {
  const env = { CARRIERBOTS_HOME: join(tmp(), ".carrierbots"), CARRIERBOTS_API: "https://api.example.test" };
  const realFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, init) => {
    seen.push(String(url));
    if (String(url) === "https://api.example.test/") return new Response(JSON.stringify({ signups: "open" }), { status: 200 });
    const body = String(url).endsWith("/challenge")
      ? { challenge: "abc", difficulty: 4 }
      : { address: "sched@carrierbots.com", token: "mps_inbox_TOPSECRET", owner_email: "me@example.com", owner_confirmed: false, claim_expires_at: "2026-12-20T00:00:00Z", authserv_id: "carrierbots.com", restrictions: {} };
    if (init?.body) assert.equal(JSON.parse(init.body).invite, "mps_invite_x");
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  };
  let printed = "";
  try {
    await main(["setup", "--name", "sched", "--for", "me@example.com", "--invite", "mps_invite_x", "--no-apps"], env, { write: (s) => (printed += s) });
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.deepEqual(seen, ["https://api.example.test/", "https://api.example.test/v0/agent-signup/challenge", "https://api.example.test/v0/agent-signup"]);
  assert.match(printed, /sched@carrierbots\.com/);
  assert.doesNotMatch(printed, /TOPSECRET/);
  assert.ok(resolveConfig(undefined, env));
});

test("pending, approve and deny work on the agent's held emails", async () => {
  const env = { CARRIERBOTS_HOME: join(tmp(), ".carrierbots") };
  const saved = saveAgent({ address: "sched@carrierbots.com", token: "mps_inbox_SECRET", ownerEmail: "me@example.com", baseUrl: "https://api.carrierbots.com", authservId: "carrierbots.com", privateJwk: { kty: "OKP", crv: "Ed25519", d: "x", x: "y", kid: "k" } }, {}, env);
  const { StateStore, loadConfig } = await import("mailpact-mcp");
  const store = new StateStore(loadConfig(saved.configPath).stateDir);
  const a = store.createApproval({ kind: "send", summary: "Subject: Invoice 7", categories: ["money"], reasons: ["touches money"] });
  const b = store.createApproval({ kind: "send", summary: "Subject: Delete old files", categories: ["deletion"], reasons: ["touches deletion"] });
  let printed = "";
  const io = { write: (s) => (printed += s) };
  await main(["pending"], env, io);
  assert.match(printed, new RegExp(a.id));
  assert.match(printed, /approve ID/);
  await main(["approve", a.id], env, io);
  await main(["deny", b.id], env, io);
  const after = new StateStore(loadConfig(saved.configPath).stateDir);
  assert.equal(after.approval(a.id).status, "approved");
  assert.equal(after.approval(b.id).status, "denied");
  printed = "";
  await main(["pending"], env, io);
  assert.match(printed, /Nothing is waiting/);
  store.add("pat@example.com");
  printed = "";
  await main(["unstop", "pat@example.com"], env, io);
  assert.match(printed, /off your agent's stop list/);
  assert.equal(new StateStore(loadConfig(saved.configPath).stateDir).has("pat@example.com"), false);
  process.exitCode = 0;
});

test("Claude Desktop on Windows: also writes the MSIX app's private copies, keeping other servers", () => {
  const home = tmp();
  const appData = join(home, "AppData", "Roaming");
  const local = join(home, "AppData", "Local");
  mkdirSync(join(appData, "Claude"), { recursive: true });
  writeFileSync(join(appData, "Claude", "claude_desktop_config.json"), JSON.stringify({ mcpServers: { other: { command: "x" } } }));
  const pkg = join(local, "Packages", "Claude_pzs8sxrjxfjjc", "LocalCache", "Roaming", "Claude");
  mkdirSync(pkg, { recursive: true });
  const data = join(local, "Claude-Data", "claude_pzs8sxrjxfjjc");
  mkdirSync(data, { recursive: true });
  writeFileSync(join(data, "claude_desktop_config.json"), JSON.stringify({ preferences: { a: 1 } }));
  mkdirSync(join(local, "Packages", "SomethingElse_abc"), { recursive: true });
  const [r] = addToClients({ home, platform: "win32", env: { APPDATA: appData, LOCALAPPDATA: local }, only: ["claude-desktop"], run: noClaude });
  assert.equal(r.status, "added");
  const read = (f) => JSON.parse(readFileSync(join(f, "claude_desktop_config.json"), "utf8"));
  for (const dir of [join(appData, "Claude"), pkg]) {
    assert.deepEqual(read(dir).mcpServers.other, { command: "x" });
    assert.deepEqual(read(dir).mcpServers.carrierbots.args, ["/c", "npx", "-y", "https://carrierbots.com/cli.tgz", "mcp"]);
  }
  assert.deepEqual(read(data).preferences, { a: 1 });
  assert.ok(read(data).mcpServers.carrierbots);
});

test("on Windows the claude command gets one command line (no DEP0190 warning)", () => {
  const calls = [];
  const run = (cmd, args, opts) => (calls.push({ cmd, args, shell: opts.shell }), { status: 0, stdout: "" });
  addToClients({ home: tmp(), platform: "win32", env: {}, only: ["claude-code"], run });
  assert.ok(calls.every((c) => c.args === undefined && c.shell === true));
  assert.ok(calls.some((c) => c.cmd === "claude mcp add carrierbots --scope user -- cmd /c npx -y https://carrierbots.com/cli.tgz mcp"));
});

test("apps look in CARRIERBOTS_HOME when it is set", () => {
  const home = tmp();
  mkdirSync(join(home, ".cursor"));
  const calls = [];
  const run = (cmd, args) => (calls.push([cmd, ...args].join(" ")), { status: 0, stdout: "" });
  addToClients({ home, platform: "linux", env: { CARRIERBOTS_HOME: "/data/cb" }, only: ["cursor", "claude-code"], run });
  assert.deepEqual(JSON.parse(readFileSync(join(home, ".cursor", "mcp.json"), "utf8")).mcpServers.carrierbots.env, { CARRIERBOTS_HOME: "/data/cb" });
  assert.ok(calls.includes("claude mcp add carrierbots --scope user -e CARRIERBOTS_HOME=/data/cb -- npx -y https://carrierbots.com/cli.tgz mcp"));
});
