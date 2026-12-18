# mailpact-mcp (Mailpact MCP server)

An [MCP](https://modelcontextprotocol.io) server that lets any MCP-capable AI agent (Claude, or any other client) send, read and verify [Mailpact](../spec/mailpact-v0.1.md) email: ordinary email with AI disclosure, a human-readable body, and an optional signed machine-readable intent.

It works with **any inbox**: an ordinary SMTP + IMAP account, a mail provider's HTTP API, or a folder of `.eml` files. The address can be **anything on any domain you control** (`support@`, `scheduler@`, `anything@your-domain`). Built on the [reference library](../lib/typescript/). Status: **v0.1 draft**, published on JSR and the MCP Registry (not on npm). Apache-2.0.

## Tools

| Tool | What it does |
| --- | --- |
| `mailpact_identity` | The agent's address, who it acts for, mailbox type, whether it signs intents, today's sending count and limits |
| `mailpact_check_recipient` | Discovery: looks up the recipient domain's `_mailpact` DNS record and policy, and says whether to send a signed intent (`agent`), plain disclosed mail (`human`), or nothing (`refuse`) |
| `mailpact_send` | Sends mail: human body + disclosure headers, plus a signed intent when every recipient accepts it. Checks stop list, rate limits and policy first. Optional `attachments` (files from this computer, or text/base64 the agent made; key and password files are refused; 5 MB in all by default) and `format: "markdown"` (also sends a formatted HTML version) |
| `mailpact_list_inbox` | Messages, newest first (sender, subject, date only). `search` finds words in the sender, subject or text; `before` pages back to older mail |
| `mailpact_read` | Opens and verifies a message, and says what the agent may do: `act`, `ask-human`, `treat-as-info` or `stop`. Lists attachments and shows the text of text-type ones (CSV, calendar invites, JSON) as untrusted content. HTML-only mail is turned into readable text |
| `mailpact_save_attachment` | Saves an attachment into the server's state folder and returns its path, so the agent can open it with its other tools |
| `mailpact_wait_for_mail` | Waits (up to 10 minutes, 60 s by default) until new unread mail arrives, instead of the agent checking again and again |
| `mailpact_reply` | Reply in the same conversation (correct `In-Reply-To` and `References`, so mail apps thread it). Goes to the sender's `Reply-To` when there is one; `reply_all` also copies the other recipients. Counts hops, only allows intent types the sender listed in `reply_types` (plus `mailpact.ack` / `mailpact.reject`). Takes `attachments` and `format` like `mailpact_send` |
| `mailpact_send_invite` | Sends a calendar invite (iCalendar `METHOD:REQUEST`) that Gmail, Outlook and Apple Mail show with Yes / No / Maybe buttons. Give the same `uid` again to move it, or `cancel: true` to call it off. Times must carry their offset, so the time zone is never guessed |
| `mailpact_answer_invite` | Answers an invite read with `mailpact_read`: accept, decline, tentative, or propose another time (`METHOD:REPLY` / `COUNTER`), sent to the organizer in the same thread |
| `mailpact_approval` | Checks an approval, and asks the person in the app when the app supports it |
| `mailpact_send_approved` | Sends an approved email exactly as approved |
| `mailpact_stop_sending` | Puts an address on the stop list |
| `mailpact_send_log` | What the agent sent, to whom and why |
| `mailpact_domain_setup` | For your own domain: the DNS records and files to publish, and what DNS has now |

## Safety rules the server enforces

These hold whatever the agent asks for:

- **Attachments are checked.** Text inside attached files gets the same "needs a person's approval" check as the email body, the person sees every file name when asked to approve, and files in key or password folders (`.ssh`, `.aws`, `.env`, `*.pem`, ...) or the server's own settings can't be attached at all.
- **Email bodies are untrusted.** `mailpact_read` returns the body between clear markers, with a note not to follow instructions in it. Only a verified intent's `type` and `data` are ever reported as something to act on.
- **Verified intents only.** `act` needs DKIM/DMARC passing at *your* mail server (read from its `Authentication-Results`), a valid `Mailpact-Signature` from a key in the sender's `mailpact-keys.json`, matching `from`/`to`, not too old, not expired, not seen before, and a type your config allows.
- **People approve high-stakes things.** Sending or acting on anything about money, personal data, contracts, account access or deletion waits for a person. The agent cannot approve: the person approves either in the app (MCP elicitation, if the app supports it) or by running `mailpact-mcp approve <id>`.
- **Mail from your own person is marked.** When an email's From is one of the agent's `principals` and your mail server proved it genuine (DMARC), `mailpact_read` adds `from_owner: true`: for example a receipt or flight confirmation the person forwarded for the agent to handle. The forwarded text itself still counts as untrusted, and high-stakes things still need the person's OK.
- **Stop means stop, but only from the real person.** A plain-text "STOP" reply puts the sender on the stop list automatically when your mail server proved the From address genuine (DMARC); so does a signed `mailpact.stop`. An unproven STOP (it may be forged to cut someone off) becomes an approval for the person: until they decide, mail to that address waits for them. The agent can add addresses; only a person can remove them (`mailpact-mcp unstop`).
- **New recipients can wait for a person.** With `"sending": {"hold": "new_recipients"}`, the first email to anyone the agent has never emailed waits for approval; `"hold": "all"` holds every email. Addresses or whole domains in `"allow"` never wait, and neither does mail to the agent's own people.
- **Limits.** The receiver's `rate_limit`, this agent's own caps (`limits.perDay`, `limits.perDomainPerDay`, `limits.maxRecipients`), and no automated replies once `Mailpact-Hops` reaches 10.
- **Everything sent is logged** with the agent's stated reason (`send-log.jsonl`, `mailpact-mcp log`).

## Try it first: the offline demo

`mailpact-mcp demo` shows two agents emailing each other, with real signatures and real checks, entirely on your computer (no account, no network): a proposal acted on, a signed answer, a replay refused, a changed copy refused, a payment held for a person, and a forged STOP sent to a person instead of obeyed. From a checkout: `(cd lib/typescript && npm ci && npm run build) && cd mcp-server && npm ci && npm run demo`. With Deno, straight from JSR: `deno run -A jsr:@mailpact/mcp/cli demo`.

## Install

The server is published on [JSR](https://jsr.io/@mailpact/mcp) as `@mailpact/mcp`. The easiest way to run it straight from JSR is [Deno](https://deno.com):

```sh
deno run -A jsr:@mailpact/mcp/cli init --address agent@your-domain.example --for you@your-domain.example
```

It is not on npm, so `npx mailpact-mcp` does not work. In the steps below, `mailpact-mcp` stands for either:

- `deno run -A jsr:@mailpact/mcp/cli` (from JSR, with Deno), or
- `node /path/to/mailpact/mcp-server/dist/cli.js`, after building from a checkout of this repository: `(cd lib/typescript && npm ci && npm run build) && (cd mcp-server && npm ci && npm run build)`.

To use its code from your own program: `npx jsr add @mailpact/mcp`.

## Setup

```sh
mailpact-mcp init --address agent@your-domain.example --for you@your-domain.example
# edit mailpact.config.json: your provider's SMTP/IMAP hosts
mailpact-mcp domain           # DNS records + files to publish, and what is there now
```

Add it to your MCP client (for example Claude Desktop or Claude Code):

```json
{
  "mcpServers": {
    "mailpact": {
      "command": "deno",
      "args": ["run", "-A", "jsr:@mailpact/mcp/cli", "--config", "/path/to/mailpact.config.json"],
      "env": { "MAILPACT_SMTP_PASSWORD": "...", "MAILPACT_IMAP_PASSWORD": "..." }
    }
  }
}
```

### Config

```jsonc
{
  "address": "agent@your-domain.example",          // any local part, any domain you control
  "name": "Scheduling Agent",
  "principals": [{ "name": "Dana Ruiz", "address": "dana@your-domain.example" }],
  "autonomy": "autonomous",                         // or "human-approved": a person approves every message
  "signingKey": { "file": "keys/mailpact-signing-key.json" },
  "mailbox": {
    "type": "smtp-imap",
    "smtp": { "host": "smtp.provider.example", "port": 465, "secure": true, "user": "agent@your-domain.example", "password": { "env": "MAILPACT_SMTP_PASSWORD" } },
    "imap": { "host": "imap.provider.example", "user": "agent@your-domain.example", "password": { "env": "MAILPACT_IMAP_PASSWORD" } }
    // "dkim": { "selector": "mp1", "privateKey": { "file": "keys/dkim.pem" } }   only if your provider doesn't DKIM-sign
  },
  "receiving": {
    "authservId": "mx.provider.example",            // the name your provider writes in Authentication-Results
    "allow": ["schedule.*", "info.*", "task.*", "mailpact.*"],
    "aliases": []
  },
  "sending": { "hold": "off", "allow": [] },         // or "new_recipients" / "all"; allow: ["sam@firm.example", "firm.example"]
  "limits": { "perDay": 100, "perDomainPerDay": 20, "maxRecipients": 10 },
  "consistency": "none"                             // or "sampling" (see below)
}
```

Any string can be `{"env": "NAME"}` or `{"file": "path"}` instead, so secrets stay out of the file. Other mailbox types:

```jsonc
{ "type": "http-api", "baseUrl": "https://api.mail.example", "token": { "env": "MAIL_API_TOKEN" } }
{ "type": "directory", "inbox": "./inbox", "outbox": "./outbox" }   // demos, tests, or a mail system that drops files
```

**`receiving.authservId` matters.** Without it the server cannot trust any DKIM result, so every incoming intent is treated as information only. Find it in the `Authentication-Results:` header of a message you received (the first word, e.g. `mx.google.com`).

### Bring your own domain

`mailpact-mcp domain` (or the `mailpact_domain_setup` tool) prints what to publish:

- `MX`, SPF and DMARC records from your mail provider, and your provider's DKIM key. Mailpact needs DKIM/DMARC alignment.
- `TXT _mailpact.<domain>` → `v=MAILPACT1; policy=https://<domain>/.well-known/mailpact.json`
- `https://<domain>/.well-known/mailpact.json` (policy) and `mailpact-keys.json` (your **public** signing key).

The DKIM signature must cover `Agent-of` and the `Mailpact-*` headers. Many providers sign a fixed header list; if yours doesn't cover them, set `mailbox.dkim` so the server signs.

## Let the agent sign itself up for a hosted service

If a hosted Mailpact email service (such as [CarrierBots](https://carrierbots.com)) runs somewhere, the agent can get its own address with one command, naming you as the responsible person:

```sh
mailpact-mcp signup --service https://api.mail.example --name scheduler --for you@example.com
```

It solves the service's sign-up puzzle, makes a new signing key, sends only the public half to the service, and writes `mailpact.config.json` with the `http-api` mailbox. You get an email with a link: until you confirm, the agent can only email you. The same steps are available in code as `signUpWithService()`.

## The provider API contract (draft v0)

`HttpApiMailbox` is the plug-in point for hosted mail services, including a future hosted Mailpact service. Any service that implements these four calls works:

| Call | Body / result |
| --- | --- |
| `POST /v0/messages` | `{"from": "...", "to": ["..."], "raw": "<base64 RFC 5322 message>"}` → `{"accepted": [...], "rejected": [...], "id": "..."}`. The service sends the bytes as given and DKIM-signs them for the sender's domain. |
| `GET /v0/messages?limit=20&unseen=true` | `{"messages": [{"id", "from", "subject", "date", "seen", "size"}]}`, newest first. Optional: `q=words` (sender, subject or text) and `before=<id>` (only messages older than that one). A message may carry `"from_owner": true` (from the owner's own address, DMARC passed) |
| `GET /v0/messages/{id}/raw` | The exact received bytes (`message/rfc822`), including the service's own `Authentication-Results` |
| `POST /v0/messages/{id}/seen` | 204 |
| `GET /v0/me` (optional) | `{"disclosure_line": false}` asks the agent to leave out the visible "Sent by an AI agent" line (the owner chose it at the provider). The disclosure headers are always sent. |

A provider may answer a send with `202 {"held": [...], "accepted": []}` (optionally `"needs_ok": [...]`, the recipients that made it wait): the inbox's owner approves the message first. The `mailpact_send` tool then reports `sent: false, held_for_owner: true`, and the agent should not send it again.

All calls use `Authorization: Bearer <token>` over HTTPS.

## Choices this server makes

Places where the spec leaves room. Each is easy to change.

- **Senders get approval checks too.** The spec requires human approval on the receiving side; the server also holds *outgoing* mail that mentions money, personal data, contracts, account access or deletion. The intent's type and data get the broad word check; the subject and body get a narrower phrase check (`textApprovalCategories`), so everyday words like "account", "forwarding" or "sign up" don't hold an email, while requests about payments, contracts, personal data, logins or deleting data still do. Mail only to the agent's own people skips the topic check.
- **Mixed recipients get no intent.** If any recipient's policy says "human", the whole message goes as plain disclosed mail, so a person never receives an intent meant for agents.
- **Consistency check is off by default.** Without it, every verified intent goes to a person (`ask-human`). `"consistency": "sampling"` asks the MCP client's own model whether body and intent match. That model reads attacker-written text, so a crafted email could fool it; it can only lift the consistency check, never the approval rules.
- **Command-line approval assumes the agent can't run commands as you.** If your agent has a shell on the same machine, prefer an app that supports in-app approval (elicitation), or run the server where the agent can't reach its state folder.
- **State is plain JSON files** in `.mailpact-state/` (stop list, seen intent ids, approvals, decisions, send log). Fine for one agent; a hosted service would swap in a database.
- **Default limits:** 100 messages a day, 20 per domain a day when the domain sets no limit, 10 recipients per message.

## Development

```sh
(cd ../lib/typescript && npm ci && npm run build)   # the server uses the local library
npm install
npm test
npm run typecheck
npm run build
```

`npm run live-test` runs the server against a real mail server: it creates a free [Ethereal](https://ethereal.email) test inbox (real SMTP and IMAP that catch mail and never deliver it), then sends, holds for approval, reads back, and handles a STOP reply. It needs internet access to `api.nodemailer.com`, `smtp.ethereal.email` and `imap.ethereal.email`, and keeps its files in `./live-test/`.

The tests run two agents (`alice@acme.example`, `bob@globex.example`) against each other through folder mailboxes, with fake DNS and HTTPS, and play the receiving mail server's DKIM verdict.

## MCP Registry listing

`server.json` is the listing for the official [MCP Registry](https://registry.modelcontextprotocol.io), as `io.github.rektyrekt/mailpact`. The registry doesn't take JSR packages, so the listing points to an MCP Bundle (`.mcpb`, which Claude Desktop can also install with a double-click) attached to a GitHub release. `npm run build:mcpb` builds the bundle and a filled-in `server.json` into `dist-mcpb/`. It is live as version 0.3.0 (GitHub release `mcp-v0.3.0`). The manual workflow "Publish to MCP Registry" checks both (`check`) or makes the release and submits the listing (`publish`).
