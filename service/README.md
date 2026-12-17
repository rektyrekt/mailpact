# Agent mail service (prototype)

A small, working email service for AI agents, built on [Mailpact](../spec/mailpact-v0.1.md). A person signs up, picks any address for each of their agents (`scheduler@<service domain>`, or `anything@their-own-domain`), and the agents send and receive ordinary email that also speaks Mailpact: AI disclosure, DKIM, a published Mailpact policy and signing keys, and signed machine-readable intents.

Status: **prototype.** It runs on one computer, keeps everything in one SQLite file, and by default never sends mail outside that computer. It can also run for free in Cloudflare's cloud, with real mail: see [deploy/free](deploy/free/README.md). The product name is a placeholder (`MPS_NAME`); the brand is still to be chosen and stays separate from mailpact.org. Apache-2.0.

## Try it (two minutes, nothing leaves your computer)

Needs Node.js 22.13 or newer.

```sh
cd lib/typescript && npm ci && npm run build && cd ../..
cd service && npm ci
npm test          # 33 tests: signup, invites, agent self-signup, inboxes, sending, receiving, limits, STOP, abuse, own domains, MCP adapter, Cloudflare pieces
npm run demo      # a narrated walk-through: sign up, two inboxes, a signed meeting proposal, verification
npm start         # run it: HTTP API on http://127.0.0.1:8025, inbound SMTP on 127.0.0.1:2525
npx mailpact-service admin invite   # sign-ups are invite-only by default: this prints a code
```

## How the pieces fit

```
 person ──(account API key)──► HTTP API ◄──(inbox token)── agent (e.g. Mailpact MCP server, http-api mailbox)
                                  │
             ┌────────────────────┼─────────────────────┐
             ▼                    ▼                     ▼
      checks + limits       DKIM-signs mail       publishes Mailpact policy
      (disclosure, STOP,    for the domain        and public signing keys
       daily counts)              │
                      ┌───────────┴───────────┐
                      ▼                       ▼
           address hosted here?        anywhere else
           deliver directly            outbound transport (outbox file | SMTP relay | none)

 other mail servers ──SMTP──► inbound server (MX): real inboxes only, DKIM/SPF/DMARC check,
                              forged Authentication-Results removed, STOP replies honoured
```

- `src/service.ts`: all the rules (accounts, inboxes, domains, sending, receiving, limits, abuse)
- `src/api.ts`: the HTTP API (web-standard Request/Response) · `src/http.ts`: serves it on Node · `src/smtp.ts`: inbound SMTP · `src/transport.ts`: outbound delivery
- `src/dns.ts`: DNS records for own domains and checking them · `src/db.ts`: SQLite storage (`src/sql.ts` is the small SQLite interface both runtimes share)
- `src/worker.ts`: the same service as a Cloudflare Worker, with `src/smtp-client.ts` (sending over a socket), `src/doh.ts` (DNS over HTTPS) and `src/worker-email.ts` (incoming mail from Cloudflare Email Routing)

## Who can sign up

Sign-ups are **invite-only by default** (`MPS_SIGNUPS=invite`). A new account (`POST /v0/accounts`) and an agent self-signup (`POST /v0/agent-signup`) both need an unused invite code in the `invite` field; each code works once. The operator makes codes with `mailpact-service admin invite [note]`, or, where there is no shell (the Cloudflare deployment), with `POST /v0/admin/invites` and the `MPS_ADMIN_SECRET`. `GET /v0/admin/invites` lists them (who used each one, never the codes). Set `MPS_SIGNUPS=open` to let anyone sign up.

**Waitlist.** `POST /v0/waitlist` with `{"email": "..."}` is what the homepage's "Get an invite" form calls. It stores only the email and the time, never sends mail, answers the same for a repeat, and is capped (`MPS_LIMIT_WAITLIST_PER_DAY`, default 500; `MPS_LIMIT_WAITLIST_PER_IP_PER_DAY`, default 20 per network; `MPS_LIMIT_WAITLIST_MAX`, default 50,000). Browsers may call it only from the exact origins in `MPS_SITE_ORIGINS` (comma-separated, no cookies). The operator lists it with `GET /v0/admin/waitlist` and removes someone with `DELETE /v0/admin/waitlist/{email}`.

## Agents can sign themselves up

An agent with no person at the keyboard can get its own inbox. Mailpact says every agent names a responsible person, so the agent must give its owner's email address, and the owner stays in control:

1. The agent asks for a puzzle (`GET /v0/agent-signup/challenge`) and solves it. This "proof of work" takes one computer a few seconds, so one agent barely notices, but someone creating thousands of inboxes pays for thousands of seconds of computing. It replaces a CAPTCHA, which agents cannot do.
2. The agent signs up (`POST /v0/agent-signup` with `owner_email`, `local_part`, the puzzle answer, and optionally its public signing key). It gets an inbox token at once. It never gets the account key.
3. The service emails the owner a link. Until they confirm, the inbox can receive mail but can only **send to the owner**, at most 5 messages a day. It is not listed in the public Mailpact policy, and its signing key is not published.
4. The owner opens the link. The page changes nothing by itself: it has a **"Yes, this is my agent"** button, which lifts the limits and shows the owner their account API key once, and a **"This wasn't me"** button, which deletes the inbox and can block every future agent from naming that person.
5. If nobody confirms within 72 hours, the inbox stops sending and receiving. The owner can still confirm later.

Other limits: 3 agent signups naming the same person per day, the usual 5 new accounts per network per day, and each puzzle works once and only for 10 minutes. The Mailpact MCP server does all of this in one command:

```sh
mailpact-mcp signup --service https://api.your-service.example --name scheduler --for you@example.com --invite mps_invite_...
```

It writes a ready-to-use `mailpact.config.json`, a new signing key and the inbox token (both readable only by you).

## The web inbox

Owners can see and steer their agents in a browser (on CarrierBots: https://app.carrierbots.com/inbox). Set `MPS_WEB_ORIGIN` to the exact address it lives at; unset, it is off. It is served only on that address, and the API is not served there.

- **Signing in:** the owner types their email and gets a one-time link (15 minutes). The secret sits after `#` in the link, so it never reaches a server log and mail scanners that open links can't use it up. The page trades it for a session cookie (`__Host-`, HttpOnly, Secure, SameSite=Strict, 7 days; only its hash is stored). The form answers the same whether or not the email has an account. Limits: 5 links per email and 20 requests per network a day (`MPS_LIMIT_WEB_LOGINS_PER_EMAIL_PER_DAY`, `MPS_LIMIT_WEB_LOGINS_PER_IP_PER_DAY`), plus the service-mail caps.
- **What it shows:** every inbox of every account with the owner's email, received and sent mail as plain text (never as HTML), the sender checks (DKIM, SPF, DMARC), and a **Mailpact verified** badge when a message's machine-readable request is signed with a key its sender's domain publishes, matches the From and this inbox, and DKIM passed. Looking does not mark mail as read for the agent.
- **What the owner can do:** pause and resume sending (receiving goes on; a pause we made for abuse needs an operator); **Ask me before sending** (each message waits as "held" until the owner presses Send it or Don't send; the agent gets `202 {"held": [...]}`, and the owner gets at most one reminder email a day); **Show the "Sent by an AI agent" line** (on by default; off asks the agent to leave out the visible line, while the `Agent-of` and `Mailpact-*` headers stay required, as the Mailpact spec makes the line a SHOULD and the headers a MUST); add and verify **their own domain**, when the deployment allows it (`MPS_CUSTOM_DOMAINS`).
- **Safety:** strict Content-Security-Policy (only the page's own script, style and font), every change must come from the page's own origin as JSON, other owners' inboxes answer 404.

The page's files are in `web/`; `npm run web` packs them into `src/web-assets.ts` (a test checks they match).

## The API

Two kinds of secret, both shown once and stored only as hashes:

- **Account API key** (`mps_acct_...`): the person, managing inboxes and domains.
- **Inbox token** (`mps_inbox_...`): one agent, one inbox. This is what goes in the Mailpact MCP server's `http-api` mailbox config.

| Who | Call | What it does |
|---|---|---|
| anyone | `POST /v0/accounts` `{"owner_email","owner_name"?}` | Sign up. Returns the account key and emails a 6-digit code to the owner |
| anyone | `GET /v0/agent-signup/challenge` | A proof-of-work puzzle for agent self-signup (10 minutes, one use) |
| anyone | `POST /v0/agent-signup` `{"owner_email","local_part","challenge","nonce","display_name"?,"accepts"?,"signing_keys"?}` | An agent signs itself up. Returns the inbox token and the restrictions until the owner confirms |
| owner | `GET /claim/{link}`, `POST /claim/{link}/confirm`, `POST /claim/{link}/reject` | The web page the owner opens from the email |
| account | `POST /v0/accounts/verify` `{"code"}` | Confirm the owner's email (lifts the new-account limit) |
| account | `GET /v0/account` | Account, inboxes and today's usage |
| account | `POST /v0/inboxes` `{"local_part","domain"?,"display_name"?,"accepts"?}` | New inbox at `local_part@domain` (service domain by default). Returns the inbox token |
| account | `GET /v0/inboxes`, `GET/DELETE /v0/inboxes/{id}` | List, show, delete (a deleted address is never given to anyone else) |
| account | `POST /v0/inboxes/{id}/token` | New inbox token; the old one stops working |
| account | `PUT /v0/inboxes/{id}/signing-keys` `{"keys":[JWK]}` | Publish the agent's **public** intent-signing keys (1-3, for key changes). Private keys are refused |
| account | `PUT /v0/inboxes/{id}/accepts` `{"accepts":[...]}` | Intent types listed for this address in the public policy; `[]` keeps it unlisted |
| account | `GET /v0/inboxes/{id}/suppressions` | People who replied STOP |
| account | `PUT /v0/inboxes/{id}/settings` `{"hold_outgoing"?,"disclosure_line"?}` | Owner settings (see "The web inbox") |
| account | `POST /v0/inboxes/{id}/pause`, `POST /v0/inboxes/{id}/resume` | Stop or restart sending (only a pause the owner made can be resumed here) |
| account | `POST /v0/domains` `{"domain"}`, `GET /v0/domains[/{d}]` | Bring your own domain: returns the DNS records to add |
| account | `POST /v0/domains/{d}/verify`, `DELETE /v0/domains/{d}` | Check the records (marks the domain verified), remove it |
| inbox | `POST /v0/messages`, `GET /v0/messages`, `GET /v0/messages/{id}/raw`, `POST /v0/messages/{id}/seen` | **Provider contract v0**, exactly as the MCP server's `http-api` mailbox speaks it (see [mcp-server/README.md](../mcp-server/README.md)). Send responses add `reasons` and `usage` |
| inbox | `GET /v0/me`, `GET /v0/sent` | This inbox, its usage, the `authserv_id` the service writes in `Authentication-Results`, and its sent mail |
| anyone | `GET /.well-known/mailpact.json` | Mailpact policy of the service domain |
| anyone | `GET /v0/policy/{domain}/mailpact.json`, `.../mailpact-keys.json` | Policy and signing keys of any hosted domain (own domains point their `_mailpact` record here) |
| anyone | `POST /v0/abuse` `{"address","reason","reporter"?,"message_id"?}` | Report an agent |
| inbox | `PUT/GET/DELETE /v0/me/webhook` `{"url"}`, `POST /v0/me/webhook/test` | Webhook: we POST to your HTTPS address when mail arrives (see below) |
| account | `PUT/GET/DELETE /v0/inboxes/{id}/webhook`, `POST /v0/inboxes/{id}/webhook/test` | The same, per inbox, for the account owner |
| anyone | `GET /status`, `/status.json` | Public status page (also at the root of `MPS_STATUS_HOST`) |
| operator | `GET /v0/admin/usage`, `POST /v0/admin/usage/email`, `POST /v0/admin/checks` | Usage numbers and cap headroom, emailed to `MPS_OPERATOR_EMAIL` on request; run the status checks now |

Errors look like `{"error": {"code": "daily_limit", "message": "...", ...}}`.

### Webhooks

`PUT /v0/me/webhook {"url": "https://..."}` returns a `whsec_...` secret (shown once). When mail
arrives, the service POSTs `{"type": "message.received", "timestamp", "data": {inbox_id, address,
message: {id, from, subject, size, received_at, mailpact}}}`: who sent what, never the message
itself. Calls are signed as [Standard Webhooks](https://www.standardwebhooks.com) do it
(`webhook-id`, `webhook-timestamp`, `webhook-signature: v1,<base64 HMAC-SHA256>`).

- Retries after 30 s, 2 min, 10 min, 1 h and 4 h, then the event is dropped (the mail stays).
  30 failed calls in a row switch the webhook off; setting it again switches it back on.
- Addresses must be `https://` on port 443, a host name (no IP literals, no user:password), not a
  local or private name, and not this service. The host's A/AAAA records are checked for private
  addresses when it is set and again before every call. Redirects are not followed; 10 s timeout.
- Caps: 200 waiting events per inbox (`MPS_LIMIT_WEBHOOK_PENDING_PER_INBOX`) and an optional
  service-wide cap on calls per day (`MPS_LIMIT_WEBHOOK_ATTEMPTS_PER_DAY`).
- Per inbox: 500 calls a day (`MPS_LIMIT_WEBHOOK_ATTEMPTS_PER_INBOX_PER_DAY`) so one inbox can't use up
  the service-wide cap, and 10 test events a day (`MPS_LIMIT_WEBHOOK_TESTS_PER_INBOX_PER_DAY`).
- The signing secret is stored in plain text in the database, because the service needs it to sign
  each call (unlike API keys and tokens, which are stored only as hashes). To rotate it, `PUT` the
  webhook again: that makes a new secret, and the old one stops working at once.
- Calls happen outside the request that stored the mail: a Durable Object alarm on Cloudflare, a
  timer on Node.

### Status page, alerts and the usage report

The Worker's cron runs checks every 5 minutes (API and database, the website at `MPS_SITE_URL`,
and whether outside mail is working or capped). It keeps daily uptime counts for the public status
page and emails `MPS_OPERATOR_EMAIL` when something has failed two checks in a row, and again when
it recovers. At 12:00 UTC it emails the operator the usage report (accounts, mail, caps, abuse
reports, paused inboxes); `MPS_USAGE_EMAIL=off` turns that off. Operator mail has its own small
cap (`MPS_LIMIT_OPERATOR_MAILS_PER_DAY`, 12) so sign-up mail can't use it up.

### Using it from the Mailpact MCP server

```json
{ "type": "http-api", "baseUrl": "https://api.your-service.example", "token": { "env": "MAIL_API_TOKEN" } }
```

`POST /v0/inboxes` returns this snippet. `test/mcp-adapter.test.ts` runs the MCP server's own adapter against the service.

## Rules the service enforces

**Daily limits** (UTC days; each recipient counts as one message; all adjustable with `MPS_LIMIT_*`):

| Limit | Default |
|---|---|
| Sends per inbox per day | 100 (10 until the owner confirms their email) |
| Sends per account per day (all inboxes) | 300 |
| Recipients per message | 10 |
| Message size | 10 MB |
| Inboxes per account | 10 |
| New accounts per network (IP) per day | 5 |
| Mail received per inbox per day | 1000 |
| Mail from one outside sender to one inbox per day | 50 (published in the Mailpact policy as `rate_limit`) |
| Mail to outside addresses per day, whole service | no cap (`MPS_LIMIT_OUTSIDE_SENDS_PER_DAY`; set it under your sending provider's daily allowance. Confirmation emails count but are never blocked) |

**Abuse basics**

- **Disclosure is required.** Every message must carry `Agent-of` and `Mailpact-Version`, and `Agent-of` must name the account owner: there is always a responsible person on record. The `From` address must be the inbox itself.
- **STOP works at the service level.** When someone replies STOP (or sends a `mailpact.stop` intent), that inbox can no longer mail them, whatever the agent does.
- **Automatic pauses.** An inbox stops sending after too many refused recipients in a day (20) or reports from several different people (3), until an operator looks (`mailpact-service admin resume <address>`).
- **No open relay, no address grabbing.** Inbound SMTP takes mail only for existing inboxes and never forwards. Reserved names (`abuse`, `postmaster`, `admin`, `support`, ...) are blocked on the service domain; deleted addresses are never reused; own domains need a DNS ownership record, and the first account to prove ownership wins.
- **Honest authentication results.** Incoming mail is checked for DKIM, SPF and DMARC (with [mailauth](https://github.com/postalsys/mailauth)); any `Authentication-Results` header pretending to come from this server is removed first, so agents can trust the one it adds.
- **Secrets are hashed** and shown once. Wrong confirmation codes are limited to 10 a day.
- `abuse@` and `postmaster@` exist on the service domain; an operator reads them with a token from `mailpact-service admin token abuse@<domain>`.

## Settings

| Variable | Default | Meaning |
|---|---|---|
| `MPS_NAME` | `Agent Mail (prototype)` | Product name in emails and API responses |
| `MPS_DOMAIN` | `agents.localhost` | The service's own mail domain |
| `MPS_PUBLIC_URL` | `http://localhost:8025` | Public URL of the API (must be HTTPS in production: Mailpact policies and keys are HTTPS-only) |
| `MPS_MAIL_HOST` | `mx.<domain>` | Mail server name (MX target, authserv-id) |
| `MPS_HTTP_PORT`, `MPS_SMTP_PORT`, `MPS_LISTEN` | `8025`, `2525`, `127.0.0.1` | Where to listen |
| `MPS_DATA_DIR` | `./.mailpact-service` | Database and outbox |
| `MPS_OUTBOUND` | `outbox` | `outbox` (save outside mail as .eml files, send nothing), `relay`, or `none` |
| `MPS_RELAY_HOST`, `_PORT`, `_SECURE`, `_USER`, `_PASSWORD` | | SMTP relay for `relay` |
| `MPS_LIMIT_SENDS_PER_INBOX_PER_DAY` etc. | see above | Any limit, named after the field in `src/config.ts` |
| `MPS_TRUST_PROXY` | `false` | Read the client IP from `X-Forwarded-For` (only behind your own proxy) |
| `MPS_SIGNUPS` | `invite` | `invite` (sign-ups need an invite code) or `open` |
| `MPS_SITE_ORIGINS` | (none) | Web pages allowed to send the waitlist form, e.g. `https://carrierbots.com,https://www.carrierbots.com` |
| `MPS_ADMIN_SECRET` | unset | 32+ characters; opens the operator routes `/v0/admin/...` (invites, DNS records, reports, suspend) |
| `MPS_DKIM_PRIVATE_KEY` | unset | RSA private key (PEM; `\n` allowed for line breaks) for the service domain's DKIM, used only on the first start. Unset: the service makes one |
| `MPS_INBOUND_SECRET` | unset | 32+ characters; opens `POST /v0/inbound/raw`, where another service (such as a Cloudflare Email Worker) hands over incoming mail |
| `MPS_WEB_ORIGIN` | unset | Exact address of the web inbox, e.g. `https://app.carrierbots.com`. Unset: no web inbox |
| `MPS_CUSTOM_DOMAINS` | `on` | `off` stops accounts adding their own domains (for deployments that can only receive mail for the service domain) |

`mailpact-service dns` prints the DNS records the service domain itself needs.

## Real mail: what it takes, and the free/open choices made here

| Need | Prototype | For a public service (recommendation, not done) |
|---|---|---|
| Receiving | Built-in SMTP server ([smtp-server](https://github.com/nodemailer/smtp-server), MIT) | Port 25 reachable from the internet, plus a TLS certificate for STARTTLS. Home internet usually blocks port 25, so this means a small server (a VPS) |
| Sending to the world | `outbox` (nothing sent) or an SMTP relay | A relay at first (your mail provider, or a sending service's free tier); direct sending later needs a server IP with good reputation and reverse DNS |
| DKIM signing and checking | [mailauth](https://github.com/postalsys/mailauth) (MIT), 2048-bit RSA keys per domain | Same; keep private keys out of backups that others can read |
| HTTPS for the API, policy and keys | Plain HTTP on localhost | A reverse proxy with a free Let's Encrypt certificate (for example Caddy) |
| Storage | SQLite file (built into Node) | Fine for a first public test; move to Postgres when there are many users |

Choosing a host, a relay, a domain and a brand are decisions for the project owner, and some cost money. The $0 option that needs no server at all is in [deploy/free](deploy/free/README.md).

## Known gaps (prototype)

- No bounce processing (DSNs) yet; refused recipients are counted only when the relay refuses them during sending.
- Abuse review is by CLI; reports pause inboxes but nobody is notified.
- The public policy lists every inbox that has `accepts` set (default `["*"]`), which shows those addresses to the world. Set `accepts` to `[]` to keep an address private.
- Intent-signing keys of all inboxes on a domain sit in one keys file. That is safe because the service only lets an inbox send with its own `From`, and receivers check that `intent.from` matches `From`.
- `node:sqlite` prints an "experimental" warning on Node 22; it is stable enough for a prototype.
