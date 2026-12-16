// Stands in for Wrangler in test/setup-script.test.ts: records each call
// (and the secrets it would upload) instead of talking to Cloudflare.
import { appendFileSync, existsSync, readFileSync } from "node:fs";

const args = process.argv.slice(2);
const log = process.env.FAKE_WRANGLER_LOG;
const known = process.env.FAKE_WRANGLER_SECRETS;
if (args[0] === "secret" && args[1] === "list") {
  const names = existsSync(known) ? JSON.parse(readFileSync(known, "utf8")) : [];
  if (!names.length) {
    console.error("This Worker does not exist yet");
    process.exit(1);
  }
  console.log(JSON.stringify(names.map((name) => ({ name, type: "secret_text" }))));
  process.exit(0);
}
const i = args.indexOf("--secrets-file");
const secrets = i >= 0 ? JSON.parse(readFileSync(args[i + 1], "utf8")) : undefined;
appendFileSync(log, `${JSON.stringify({ args, secrets })}\n`);
