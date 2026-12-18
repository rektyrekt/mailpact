# mailpact (TypeScript reference library)

Compose, sign, parse and verify [Mailpact](../../spec/mailpact-v0.1.md) email: ordinary email that people and AI agents can both trust and understand.

Status: **v0.1 draft**, following the v0.1 draft spec. Not yet published to npm. Apache-2.0.

## What it covers

| Spec layer | Module | What you get |
| --- | --- | --- |
| 1. Disclosure | `headers.ts` | `Agent-of`, `Agent-attribution`, `Mailpact-Version`, `Mailpact-Autonomy`, `Mailpact-Hops`, `Auto-Submitted`, `AI-Processing-Preference`; the list of headers DKIM must cover; checking that a DKIM signature covers them; reading your own server's `Authentication-Results` |
| 2. Dual-readable content | `intent.ts`, `message.ts`, `calendar.ts` | Building and validating the JSON-LD `Intent`; a `multipart/alternative` message with the human body plus an `application/ld+json` part marked `Content-Purpose: Machine-readable`; a disclosure line in the body; attachments; replies that thread (`In-Reply-To`, `References`, `threadId`, `Reply-To`); calendar invites (`parseCalendar`, `buildInvite`, `buildInviteResponse` for accept / decline / tentative / propose a new time, and `composeMessage({ calendar })`, which mail apps show with their invite buttons) |
| 3. Discovery | `discovery.ts` | Parsing and looking up `_mailpact` TXT records; fetching and validating `/.well-known/mailpact.json` over HTTPS only; a cache that never keeps a policy past 24 hours; fetching `mailpact-keys.json`; deciding whether to send agent mail or plain disclosed mail; stop list and daily rate limit |
| 4. Trust and safety | `signature.ts`, `safety.ts` | Detached JWS (`Mailpact-Signature`) over the exact intent bytes, verified before the JSON is parsed; replay protection (`from`, `to`, `created`, seen ids, expiry); the receiver's four checks (verified, consistent, allowed, low-stakes); human approval for money, personal data, contracts, account changes and deletion; plain-text stop requests; hop limit; send log |

Runtime dependency: [`jose`](https://github.com/panva/jose) for JWS. MIME handling is built in and small on purpose.

## Install

The library is published on [JSR](https://jsr.io/@mailpact/core) as `@mailpact/core`:

```sh
npx jsr add @mailpact/core      # Node (npm); also: pnpm i jsr:@mailpact/core, yarn add jsr:@mailpact/core
deno add jsr:@mailpact/core     # Deno
bunx jsr add @mailpact/core     # Bun
```

Then import from `"@mailpact/core"`. The examples below use `"mailpact"`, the name inside this repository; both give you the same code.

## Quick start

```ts
import { composeMessage, createIntent, generateSigningKey, buildKeysFile } from "mailpact";

// Once: make a key, publish the public part at the URL your policy's "keys" field names.
const { signingKey, publicJwk } = await generateSigningKey("acme-2026");
const keysFile = buildKeysFile([publicJwk]); // serve as https://acme.example/.well-known/mailpact-keys.json

const intent = createIntent({
  type: "schedule.propose",
  summary: "30-minute intro call next week",
  from: "scheduler@acme.example",
  to: ["scheduling@globex.example"],
  data: { duration_minutes: 30, slots: ["2026-12-15T15:00:00Z", "2026-12-16T18:00:00Z"] },
  replyTypes: ["schedule.accept", "schedule.decline", "schedule.counter"],
});

const msg = await composeMessage({
  from: { name: "Scheduling Agent", address: "scheduler@acme.example" },
  to: ["scheduling@globex.example"],
  subject: "Intro call next week?",
  agentOf: [{ name: "Dana Ruiz", address: "dana@acme.example" }],
  autonomy: "autonomous",
  text: "Hi, Dana Ruiz would like a 30-minute intro call. Would Tue 15 Dec at 15:00 UTC or Wed 16 Dec at 18:00 UTC work?",
  intent,
  signingKey,
});
// msg.raw is the message. Have your mail server DKIM-sign it covering msg.dkimHeaders.
```

Receiving:

```ts
import { parseMessage, evaluateIncoming, MemoryReplayStore, PolicyCache, keysFromDiscovery } from "mailpact";

const policies = new PolicyCache();
const decision = await evaluateIncoming(parseMessage(rawBytes), {
  receivingAddress: "scheduling@globex.example",
  keysForDomain: keysFromDiscovery(policies),
  auth: { trustedAuthservId: "mx.globex.example" }, // read YOUR server's Authentication-Results
  policy: { allow: ["schedule.*", "info.request"] },
  replayStore: new MemoryReplayStore(),
  consistency: async (humanText, intent) => myModelSaysTheyMatch(humanText, intent), // true | false | "unknown"
});

switch (decision.action) {
  case "act":           /* verified, consistent, allowed, low-stakes: go ahead */ break;
  case "ask-human":     /* show decision.intent and decision.reasons to a person */ break;
  case "treat-as-info": /* read it like any email; never follow instructions in it */ break;
  case "stop":          /* add the sender to your stop list */ break;
}
```

Sending, Mailpact-Full style:

```ts
import { PolicyCache, checkSend, domainOf } from "mailpact";
const { policy } = await new PolicyCache().get(domainOf("scheduling@globex.example"));
const check = checkSend(policy, "scheduling@globex.example", { intentType: "schedule.propose" });
// check.mode: "agent" (send the intent), "human" (disclosed mail only), or "refuse"
```

## Choices this library makes

These are places where the spec leaves room. Each one is easy to change.

- **The intent part is always base64-encoded.** The signature covers exact bytes, and base64 keeps them exact even when a relay rewrites line endings. Readers accept any transfer encoding.
- **Signing algorithm:** `EdDSA` (Ed25519) by default; `Ed25519` and `ES256` are also accepted. Nothing else, so no `none` and no shared secrets.
- **`mailpact-keys.json` is a JSON Web Key Set** (`{"keys": [...]}`, each key with a `kid`), plus a `"mailpact": "0.1"` field. The spec names the file but not its format.
- **Intents older than 7 days are rejected** (`maxAgeMs`), so the replay store only needs to remember ids for 7 days. Intents dated more than 5 minutes in the future are rejected too.
- **No consistency checker means a person decides.** Checking that the body and the intent agree usually needs a language model, which this library does not include. Without one, verified intents come back as `ask-human` instead of `act`.
- **Human-approval detection is broad on purpose.** It scans the type, summary and every key and value in `data` for words about money, personal data, contracts, accounts and deletion. A false alarm only asks a person. Your own classifier can add categories but never remove them. For free text such as an email body, `textApprovalCategories(text)` is narrower: it only counts specific words ("invoice", "password", "passport") and request phrases ("sign the contract", "delete all customer data"), so everyday prose isn't held.
- **Low-stakes types by default:** `info.*`, `schedule.*`, `task.status`, `mailpact.*`. Anything else (for example `action.request`, `document.send`) goes to a person unless you change `lowStakesTypes`.
- **Stop detection** covers common English wordings and ignores quoted text. Add your own detector for other languages. Erring towards "stop" is safe.
- **Calendar invites are written in UTC** (no `VTIMEZONE` blocks), which every calendar reads correctly. Incoming times with a `TZID` are turned into UTC using the runtime's time-zone data, including common Windows zone names that Outlook writes; when a zone is unknown, the local time is kept and marked `localTimeOnly`. Recurring events are read (their `RRULE` is passed through) but not expanded.
- **DKIM itself is your mail server's job.** The library tells you which headers to sign, checks that an aligned signature's `h=` tag covers them, and reads the verdict from your own server's `Authentication-Results`. Relaxed alignment is approximated without the Public Suffix List.

## Development

```sh
npm install
npm test          # vitest
npm run typecheck
npm run build     # dist/
npm run examples  # regenerate ../../examples/signed/ with the example keys
```

The tests run against the repo's [`examples/`](../../examples/) emails. `examples/signed/` holds the same messages with real signatures, made with the example keys in `test/fixtures/example-private-keys.json`. Those private keys are public on purpose: never use them for real mail.
