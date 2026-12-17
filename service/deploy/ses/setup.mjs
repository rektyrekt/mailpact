#!/usr/bin/env node
/**
 * Sets up Amazon SES for CarrierBots custom domains. Run by the "Set up
 * custom domains (Amazon SES)" workflow, after the one-time bootstrap.sh in
 * AWS CloudShell. Safe to run again: every step checks what already exists.
 *
 *   node deploy/ses/setup.mjs setup    create or fix everything, new worker key
 *   node deploy/ses/setup.mjs status   show what is set up (changes nothing)
 *
 * Needs: AWS credentials in the environment (the workflow gets short-lived
 * ones through GitHub's OpenID Connect), CLOUDFLARE_API_TOKEN (to give the
 * Worker its SES settings as secrets), and optionally OPERATOR_EMAIL (for the
 * spending alert). Nothing secret is printed: this repository's logs are public.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const wranglerConfig = join(here, "..", "free", "wrangler.jsonc");
const conf = JSON.parse(readFileSync(wranglerConfig, "utf8").replace(/^\s*\/\/.*$/gm, ""));
const API_URL = conf.vars.MPS_PUBLIC_URL;
const REGION = "us-east-1";
const TOPIC = "carrierbots-inbound";
const RULE_SET = "carrierbots";
const RULE = "carrierbots-custom-domains";
const USER = "carrierbots-worker";
const PREFIX = "inbound/";

const report = [];
function say(line = "") {
  report.push(line);
  console.log(line.replace(/[*`]/g, ""));
}
function flush() {
  if (process.env.GITHUB_STEP_SUMMARY && report.length) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${report.join("\n")}\n`);
  report.length = 0;
}
function fail(msg) {
  say(`\n**Stopped:** ${msg}`);
  flush();
  console.log(`::error::${msg}`);
  process.exit(1);
}
const notice = (title, msg) => console.log(`::notice title=${title}::${msg.replace(/\n/g, "%0A")}`);

/** Run the AWS CLI and parse its JSON answer. `quiet` keeps the output (which may hold a secret) out of the log. */
function aws(args, { allow = [], quiet = false } = {}) {
  try {
    const out = execFileSync("aws", [...args, "--region", REGION, "--output", "json"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return out.trim() ? JSON.parse(out) : {};
  } catch (e) {
    const err = String(e.stderr ?? e.message);
    if (allow.some((a) => err.includes(a))) return undefined;
    fail(`aws ${args.slice(0, 2).join(" ")} failed: ${quiet ? "(details hidden)" : err.trim().split("\n").pop()}`);
  }
}

function wrangler(args) {
  try {
    execFileSync("npx", ["--no-install", "wrangler", ...args, "-c", wranglerConfig], { cwd: join(here, "..", ".."), stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" });
  } catch (e) {
    const why = `${e.stdout ?? ""}\n${e.stderr ?? ""}`
      .split("\n")
      .filter((l) => /\[ERROR\]|error/i.test(l))
      .map((l) => l.replace(/\x1b\[[0-9;]*m/g, "").trim())
      .slice(0, 4)
      .join(" | ");
    fail(`wrangler ${args[0]} ${args[1] ?? ""} failed${why ? `: ${why}` : ""}`);
  }
}

const account = () => aws(["sts", "get-caller-identity"]).Account;

function bucketSetup(acct, bucket) {
  aws(["s3api", "create-bucket", "--bucket", bucket], { allow: ["BucketAlreadyOwnedByYou"] });
  aws(["s3api", "put-public-access-block", "--bucket", bucket, "--public-access-block-configuration", "BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true"]);
  aws(["s3api", "put-bucket-encryption", "--bucket", bucket, "--server-side-encryption-configuration", JSON.stringify({ Rules: [{ ApplyServerSideEncryptionByDefault: { SSEAlgorithm: "AES256" } }] })]);
  // Received mail is deleted as soon as it is delivered; anything left over goes after 7 days.
  aws(["s3api", "put-bucket-lifecycle-configuration", "--bucket", bucket, "--lifecycle-configuration", JSON.stringify({ Rules: [{ ID: "expire-received-mail", Status: "Enabled", Filter: { Prefix: PREFIX }, Expiration: { Days: 7 } }] })]);
  aws([
    "s3api",
    "put-bucket-policy",
    "--bucket",
    bucket,
    "--policy",
    JSON.stringify({
      Version: "2012-10-17",
      Statement: [
        {
          Sid: "SesStoresReceivedMail",
          Effect: "Allow",
          Principal: { Service: "ses.amazonaws.com" },
          Action: "s3:PutObject",
          Resource: `arn:aws:s3:::${bucket}/${PREFIX}*`,
          Condition: { StringEquals: { "AWS:SourceAccount": acct }, ArnLike: { "AWS:SourceArn": `arn:aws:ses:${REGION}:${acct}:receipt-rule-set/${RULE_SET}:receipt-rule/*` } },
        },
      ],
    }),
  ]);
}

function topicSetup(acct) {
  const arn = aws(["sns", "create-topic", "--name", TOPIC]).TopicArn;
  aws([
    "sns",
    "set-topic-attributes",
    "--topic-arn",
    arn,
    "--attribute-name",
    "Policy",
    "--attribute-value",
    JSON.stringify({
      Version: "2012-10-17",
      Statement: [
        { Sid: "OwnerManages", Effect: "Allow", Principal: { AWS: `arn:aws:iam::${acct}:root` }, Action: ["SNS:GetTopicAttributes", "SNS:SetTopicAttributes", "SNS:Subscribe", "SNS:ListSubscriptionsByTopic", "SNS:Publish"], Resource: arn },
        { Sid: "SesAnnouncesMail", Effect: "Allow", Principal: { Service: "ses.amazonaws.com" }, Action: "SNS:Publish", Resource: arn, Condition: { StringEquals: { "AWS:SourceAccount": acct } } },
      ],
    }),
  ]);
  return arn;
}

function ruleSetup(bucket, topicArn) {
  aws(["ses", "create-receipt-rule-set", "--rule-set-name", RULE_SET], { allow: ["AlreadyExists"] });
  // No recipients listed: the rule covers every domain verified in SES, which are exactly the customer domains.
  const rule = { Name: RULE, Enabled: true, TlsPolicy: "Optional", ScanEnabled: true, Actions: [{ S3Action: { BucketName: bucket, ObjectKeyPrefix: PREFIX, TopicArn: topicArn } }] };
  const set = aws(["ses", "describe-receipt-rule-set", "--rule-set-name", RULE_SET]);
  const has = (set.Rules ?? []).some((r) => r.Name === RULE);
  aws(["ses", has ? "update-receipt-rule" : "create-receipt-rule", "--rule-set-name", RULE_SET, "--rule", JSON.stringify(rule)]);
  aws(["ses", "set-active-receipt-rule-set", "--rule-set-name", RULE_SET]);
}

/** A new key for the Worker's user, handed straight to the Worker as secrets; older keys are then removed. */
function workerKey(acct, bucket, topicArn) {
  const old = aws(["iam", "list-access-keys", "--user-name", USER]).AccessKeyMetadata ?? [];
  // A user may have two keys: make room for the new one first.
  if (old.length >= 2) {
    const oldest = old.sort((a, b) => a.CreateDate.localeCompare(b.CreateDate))[0];
    aws(["iam", "delete-access-key", "--user-name", USER, "--access-key-id", oldest.AccessKeyId]);
  }
  const key = aws(["iam", "create-access-key", "--user-name", USER], { quiet: true }).AccessKey;
  console.log(`::add-mask::${key.SecretAccessKey}`);
  const dir = mkdtempSync(join(tmpdir(), "ses-"));
  const file = join(dir, "secrets.json");
  try {
    writeFileSync(
      file,
      JSON.stringify({ MPS_SES_REGION: REGION, MPS_SES_BUCKET: bucket, MPS_SES_TOPIC_ARN: topicArn, MPS_SES_ACCESS_KEY_ID: key.AccessKeyId, MPS_SES_SECRET_ACCESS_KEY: key.SecretAccessKey }),
      { mode: 0o600 },
    );
    wrangler(["secret", "bulk", file]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  for (const k of aws(["iam", "list-access-keys", "--user-name", USER]).AccessKeyMetadata ?? [])
    if (k.AccessKeyId !== key.AccessKeyId) aws(["iam", "delete-access-key", "--user-name", USER, "--access-key-id", k.AccessKeyId]);
}

async function subscribe(topicArn) {
  const endpoint = `${API_URL}/v0/inbound/ses`;
  const subs = aws(["sns", "list-subscriptions-by-topic", "--topic-arn", topicArn]).Subscriptions ?? [];
  const mine = subs.find((s) => s.Endpoint === endpoint);
  if (mine && !String(mine.SubscriptionArn).startsWith("Pending")) return "confirmed";
  aws(["sns", "subscribe", "--topic-arn", topicArn, "--protocol", "https", "--notification-endpoint", endpoint]);
  // The Worker confirms it by itself; give it a moment.
  for (let i = 0; i < 12; i++) {
    await new Promise((r) => setTimeout(r, 5000));
    const s = (aws(["sns", "list-subscriptions-by-topic", "--topic-arn", topicArn]).Subscriptions ?? []).find((x) => x.Endpoint === endpoint);
    if (s && !String(s.SubscriptionArn).startsWith("Pending")) return "confirmed";
  }
  return "waiting for the Worker to confirm (run this again after the next deploy)";
}

function productionAccess() {
  const acc = aws(["sesv2", "get-account"]);
  if (acc.ProductionAccessEnabled) return "approved: can send to anyone";
  const review = acc.Details?.ReviewDetails?.Status;
  if (review === "PENDING") return "asked; Amazon is reviewing it (usually about a day)";
  if (review === "DENIED" || review === "FAILED") return `Amazon said no (${review}); see the AWS support case`;
  aws([
    "sesv2",
    "put-account-details",
    "--production-access-enabled",
    "--mail-type",
    "TRANSACTIONAL",
    "--website-url",
    "https://carrierbots.com",
    "--contact-language",
    "EN",
    "--use-case-description",
    [
      "CarrierBots (https://carrierbots.com) gives AI agents their own email addresses. This SES account sends and receives mail only for customer-owned domains that have proved ownership with a DNS TXT record and published our DKIM key; our own domain uses another provider.",
      "Mail is one-to-one, written by an agent on behalf of a named person, and every message carries Agent-Of disclosure headers (IETF draft-chuang-agent-attribution-header-fields). No marketing or bulk mail: 10 recipients per message at most, 100 messages per inbox and 300 per account per day, and a service-wide daily and 30-day cap.",
      "Abuse controls: open sign-ups need proof-of-work and email confirmation; inboxes pause automatically after 20 rejected recipients a day or 3 abuse reports; recipients can reply STOP to block an agent; abuse@carrierbots.com is monitored.",
      "Bounces and complaints: we use the SES account-level suppression list for bounces and complaints, and the service suppresses addresses that reject mail.",
    ].join("\n\n"),
  ]);
  return "asked just now; Amazon usually answers within a day (by email to the AWS account)";
}

function budget(acct) {
  const to = process.env.OPERATOR_EMAIL;
  if (!to) return "skipped (no OPERATOR_EMAIL secret)";
  const name = "carrierbots-monthly";
  const exists = aws(["budgets", "describe-budget", "--account-id", acct, "--budget-name", name], { allow: ["NotFoundException"] });
  if (exists) return "already set ($1 a month)";
  aws(
    [
      "budgets",
      "create-budget",
      "--account-id",
      acct,
      "--budget",
      JSON.stringify({ BudgetName: name, BudgetLimit: { Amount: "1", Unit: "USD" }, TimeUnit: "MONTHLY", BudgetType: "COST" }),
      "--notifications-with-subscribers",
      JSON.stringify([{ Notification: { NotificationType: "ACTUAL", ComparisonOperator: "GREATER_THAN", Threshold: 100, ThresholdType: "PERCENTAGE" }, Subscribers: [{ SubscriptionType: "EMAIL", Address: to }] }]),
    ],
    { quiet: true },
  );
  return "set: you get an email if AWS costs pass $1 in a month";
}

async function setup() {
  if (!process.env.CLOUDFLARE_API_TOKEN) fail("The CLOUDFLARE_API_TOKEN secret is missing.");
  const acct = account();
  const bucket = `carrierbots-inbound-${acct}`;
  say("## Custom domains: Amazon SES setup");
  bucketSetup(acct, bucket);
  say("- Storage for received mail: ready (private, encrypted, emptied after delivery)");
  const topicArn = topicSetup(acct);
  say("- New-mail announcements: ready");
  ruleSetup(bucket, topicArn);
  say("- Receiving rule: active");
  aws(["sesv2", "put-account-suppression-attributes", "--suppressed-reasons", "BOUNCE", "COMPLAINT"]);
  say("- Bounce and complaint protection: on");
  workerKey(acct, bucket, topicArn);
  say("- CarrierBots service: has its own limited AWS key (stored as a Cloudflare secret, never shown)");
  say(`- Spending alert: ${budget(acct)}`);
  say(`- Amazon's approval to send to anyone: ${productionAccess()}`);
  say(`- Link from AWS to CarrierBots: ${await subscribe(topicArn)}`);
  notice("SES setup", "Done. See the run summary.");
  flush();
}

function status() {
  const acct = account();
  const acc = aws(["sesv2", "get-account"]);
  const active = aws(["ses", "describe-active-receipt-rule-set"]);
  const ids = aws(["sesv2", "list-email-identities"]).EmailIdentities ?? [];
  const topicArn = `arn:aws:sns:${REGION}:${acct}:${TOPIC}`;
  const subs = aws(["sns", "list-subscriptions-by-topic", "--topic-arn", topicArn], { allow: ["NotFound"] })?.Subscriptions ?? [];
  const sub = subs.find((s) => s.Endpoint === `${API_URL}/v0/inbound/ses`);
  say("## Custom domains: Amazon SES status");
  say(`- Approved to send to anyone: ${acc.ProductionAccessEnabled ? "yes" : `not yet (${acc.Details?.ReviewDetails?.Status ?? "not asked"})`}`);
  say(`- Sending limit: ${acc.SendQuota?.Max24HourSend ?? "?"} a day, ${acc.SendQuota?.MaxSendRate ?? "?"} a second; sent in the last 24 hours: ${acc.SendQuota?.SentLast24Hours ?? 0}`);
  say(`- Receiving rule set active: ${active.Metadata?.Name === RULE_SET ? "yes" : "no"}`);
  say(`- Link from AWS to CarrierBots: ${sub ? (String(sub.SubscriptionArn).startsWith("Pending") ? "waiting for confirmation" : "confirmed") : "missing"}`);
  say(`- Customer domains in SES: ${ids.length} (${ids.filter((i) => i.SendingStatus).length} ready to send)`);
  flush();
}

const cmd = process.argv[2];
if (cmd === "setup") await setup();
else if (cmd === "status") status();
else fail("Use: setup.mjs setup|status");
