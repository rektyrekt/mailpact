// Builds the setup command as one self-contained file, packed as an npm
// tarball that `npx` can run straight from a web address:
//   npx -y https://carrierbots.com/cli.tgz setup
// Everything it needs (the Mailpact MCP server, the MCP SDK, ...) is bundled
// in, so nothing has to be published to the npm registry.
// Usage: node scripts/build-tarball.mjs OUT_FILE   (default: ../site/public/cli.tgz)
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const out = resolve(process.argv[2] ?? join(here, "..", "site", "public", "cli.tgz"));
const pkg = JSON.parse(readFileSync(join(here, "package.json"), "utf8"));
const dir = mkdtempSync(join(tmpdir(), "carrierbots-pkg-"));
// npx keeps the first copy of a URL forever, so each release gets its own URL
// (https://carrierbots.com/cli-<version>.tgz) and the apps are pointed at it.
// The site redirects every cli-*.tgz to the latest cli.tgz.
const build_ = process.env.CARRIERBOTS_VERSION ?? "";
if (build_ && !/^[a-z0-9.-]{1,40}$/.test(build_)) throw new Error("CARRIERBOTS_VERSION must be letters, digits, dots or dashes");

await build({
  entryPoints: [join(here, "bin", "carrierbots.mjs")],
  outfile: join(dir, "carrierbots.mjs"),
  bundle: true,
  minify: true,
  platform: "node",
  format: "esm",
  target: "node22",
  // Some bundled packages still call require(); give them one.
  banner: { js: "import { createRequire as __cbRequire } from 'node:module'; const require = __cbRequire(import.meta.url);" },
  logLevel: "warning",
  define: { __CARRIERBOTS_VERSION__: JSON.stringify(build_) },
});
writeFileSync(
  join(dir, "package.json"),
  JSON.stringify(
    { name: pkg.name, version: build_ ? `${pkg.version}-${build_}` : pkg.version, description: pkg.description, license: pkg.license, type: "module", bin: { carrierbots: "carrierbots.mjs" }, engines: pkg.engines, homepage: pkg.homepage },
    null,
    2,
  ) + "\n",
);
copyFileSync(join(here, "README.md"), join(dir, "README.md"));
copyFileSync(join(here, "LICENSE"), join(dir, "LICENSE"));
const file = execFileSync("npm", ["pack", "--silent", "--pack-destination", dir], { cwd: dir, encoding: "utf8", shell: process.platform === "win32" }).trim().split("\n").pop();
mkdirSync(dirname(out), { recursive: true });
// Copy, not rename: the temp folder can be on another drive (Windows runners).
copyFileSync(join(dir, file), out);
rmSync(dir, { recursive: true, force: true });
console.log(`Wrote ${out}`);
