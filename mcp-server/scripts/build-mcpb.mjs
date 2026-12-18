// Builds the MCP Bundle (.mcpb) that the MCP Registry listing points to, and
// the listing itself: server.json filled in with the version, download URL and SHA-256.
//
//   npm run build:mcpb   -> dist-mcpb/mailpact-mcp-<version>.mcpb and dist-mcpb/server.json
//
// The bundle is one JavaScript file (everything bundled with esbuild, including
// the Mailpact library) plus manifest.json. It is published as an asset of the
// GitHub release mcp-v<version>; see .github/workflows/publish-mcp-registry.yml.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const version = pkg.version;
const out = join(root, "dist-mcpb");
const stage = join(out, "stage");
rmSync(out, { recursive: true, force: true });
mkdirSync(join(stage, "server"), { recursive: true });

await build({
  entryPoints: [join(root, "src", "cli.ts")],
  outfile: join(stage, "server", "mailpact-mcp.mjs"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  // Some bundled packages still call require(); give them one.
  banner: { js: "import { createRequire as __mpRequire } from 'node:module'; const require = __mpRequire(import.meta.url);" },
  logLevel: "warning",
});

const manifest = JSON.parse(readFileSync(join(root, "mcpb", "manifest.json"), "utf8"));
manifest.version = version;
writeFileSync(join(stage, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
cpSync(join(root, "LICENSE"), join(stage, "LICENSE"));
cpSync(join(root, "README.md"), join(stage, "README.md"));

const file = `mailpact-mcp-${version}.mcpb`;
// The official packer checks the manifest against the MCPB schema while it zips.
execFileSync("npx", ["-y", "@anthropic-ai/mcpb@2", "pack", stage, join(out, file)], { stdio: "inherit", shell: process.platform === "win32" });
const sha = createHash("sha256").update(readFileSync(join(out, file))).digest("hex");

const server = JSON.parse(readFileSync(join(root, "server.json"), "utf8"));
server.version = version;
server.packages[0].version = version;
server.packages[0].identifier = `https://github.com/rektyrekt/mailpact/releases/download/mcp-v${version}/${file}`;
server.packages[0].fileSha256 = sha;
writeFileSync(join(out, "server.json"), JSON.stringify(server, null, 2) + "\n");
rmSync(stage, { recursive: true, force: true });
console.log(`${file}\nsha256 ${sha}`);
