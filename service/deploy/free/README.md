# Run the agent mail service for free (Cloudflare + Resend)

This runs the whole service in the cloud for $0, with no server and no credit card. None of your own computers is involved.

| Piece | What does it | Free allowance |
|---|---|---|
| The service itself | A **Cloudflare Worker**: a small program Cloudflare runs on its servers. It doesn't sleep. | 100,000 requests a day |
| The data (accounts, inboxes, mail) | A **Durable Object**: a small SQLite database that lives next to the Worker | 5 GB in total; 100,000 row writes a day |
| Receiving mail for `@<domain>` | **Cloudflare Email Routing** hands every message to the Worker | No published cap |
| Sending mail to the outside world | **Cloudflare Email Sending** (the Worker's `EMAIL` binding) | Free plan: only to the account's **verified destination addresses**. Anyone else needs Workers Paid ($5/month, 3,000 emails included) |
| HTTPS for the API | Cloudflare, automatically | Included |

## What the free version limits

- **Outside mail reaches only verified addresses.** On Cloudflare's free plan, the service can email only addresses you have verified in Cloudflare (Email → Email Routing → Destination addresses; Cloudflare sends each one a confirm link). Mail between inboxes on the service, and all incoming mail, work for everyone. We first planned Resend for sending, but Resend refuses free domains like `dpdns.org`; the old Resend path still works for a domain you own (`MPS_OUTBOUND=relay`).

- **90 outgoing emails a day for the whole service** (`MPS_LIMIT_OUTSIDE_SENDS_PER_DAY`), so Resend's 100 a day is never hit; the last 10 are for confirmation emails. After that, agents get a clear "try tomorrow" answer. Mail between inboxes on the service doesn't count.
- **Addresses only on the service domain.** Bring-your-own-domain is off (`MPS_CUSTOM_DOMAINS=off`), because Email Routing only receives for domains in this Cloudflare account.
- **Messages up to 256 KB.** The free plan allows 10 ms of computing time ("CPU time") per request. Signing or checking a message takes about 20 ms per MB, so 256 KB keeps every request inside the limit. Plain text emails are usually under 20 KB, so this rarely matters. On a paid plan you can raise `MPS_LIMIT_MAX_MESSAGE_BYTES`.
- **Every request fits in 10 ms.** `npm run cpu-budget` measures each kind of request (see below), and CI fails if one the free deployment allows goes over. The one slow job, making the domain's DKIM key, happens in the deploy workflow instead of in the Worker.
- **Sign-ups are open** (`MPS_SIGNUPS=open`, since 2026-12-17). Set it back to `invite` and deploy to require a code from you again. Every sign-up is still capped by the limits below.
- **abuse@ and postmaster@** are stored in the service and also forwarded to the OPERATOR_EMAIL secret (it must be a verified destination address in Cloudflare Email Routing). The address stays secret.

## What you do (once, on your phone)

1. **Cloudflare account**: sign up at <https://dash.cloudflare.com/sign-up>.
2. **Cloudflare key** (an "API token": a password that lets the setup script make changes in your Cloudflare account, and nothing else). Open the ready-made link from the thread. Make sure the list has Zone: Edit, DNS: Edit, Zone Settings: Edit, Email Routing Rules: Edit, Workers Scripts: Edit, Workers Routes: Edit, and Account Settings: Read. Then tap **Create Token**.
3. **Resend account**: sign up at <https://resend.com/signup>, then create an API key with **Full access** at <https://resend.com/api-keys>.
4. **Save both keys as repository secrets.** A secret is stored encrypted by GitHub. Workflows can use it, but nobody can read it back, not even you. Open <https://github.com/rektyrekt/mailpact/settings/secrets/actions/new> and add:
   - `CLOUDFLARE_API_TOKEN`, with the Cloudflare token as the value;
   - `RESEND_API_KEY`, with the Resend key as the value.
5. **Run the workflow.** Open <https://github.com/rektyrekt/mailpact/actions/workflows/deploy-free.yml>, tap **Run workflow**, keep `deploy`, and tap the green **Run workflow** button.
   - It first checks that both keys work, and says plainly which one is wrong if not.
   - The first run adds the domain to Cloudflare and shows two **nameservers** on the run's summary page. Nameservers tell the internet which company answers questions about your domain.
   - At DigitalPlat, replace the domain's nameservers with those two.
   - Then run the workflow again. It asks Cloudflare to check the nameservers right away and waits up to 15 minutes, so this second run usually finishes everything. If Cloudflare needs longer, run it again later.
   - At the end it checks the live service from the outside (API, discovery file, MX, DKIM, DMARC and `_mailpact` records) and shows ✅ or ❌ for each.
6. **Make your first invite code.** Save your own email address as the `OPERATOR_EMAIL` secret (same page as the other secrets), then run the workflow again with `invite`. The code is emailed to you. It is never shown on the run's page, because this repository is public and anyone can read those pages.

To cut off access at any time, delete the token in Cloudflare or the key in Resend.

## What the workflow does (`setup.mjs`)

`deploy` is safe to run again. Each step checks what already exists before it changes anything.

0. **Keys.** It checks that the Cloudflare token and the Resend key both work before it changes anything.
1. **Domain.** It finds your Cloudflare account and adds the domain if it is missing. If the domain isn't active yet, it asks Cloudflare to check, waits up to `wait_minutes` (15), and otherwise shows the nameservers and stops.
2. **Resend.**
   - Adds the domain to Resend.
   - Turns off open and click tracking. Tracking rewrites messages, which would break our DKIM signature.
   - Adds Resend's DKIM and SPF records to Cloudflare DNS, on `resend._domainkey` and `send`. They don't clash with ours.
   - Starts verification.
3. **Worker.**
   - Deploys the Worker at `api.<domain>` together with its secrets, in one step (`wrangler deploy --secrets-file`), so it never runs without them:
     - the Resend key, used as the SMTP password;
     - the inbound secret;
     - the admin secret;
     - on the first deploy only, the domain's DKIM private key (`MPS_DKIM_PRIVATE_KEY`). Later deploys keep it.
   - The inbound and admin secrets are derived from the Cloudflare token, so there is nothing more to store. A new token gives new values on the next deploy.
   - Wrangler (Cloudflare's command-line tool) is the version pinned in `package-lock.json`.
4. **Receiving.** It turns on Email Routing, which adds Cloudflare's MX and SPF records. Then it points the catch-all rule ("all addresses") at the Worker.
5. **Service records.** It reads the service's own DNS records from `GET /v0/admin/dns` and adds three of them:
   - the DKIM key on `mps1._domainkey`;
   - DMARC;
   - the Mailpact discovery record `_mailpact`.

6. **Live checks.** It looks at the service from the outside and lists ✅ or ❌ for each part.

`invite` makes single-use invite codes and emails them to `OPERATOR_EMAIL`. `revoke-invites` makes every unused code stop working (use it if a code may have leaked). `status` shows what is set up and runs the live checks again. `status` never changes anything.

## Costs and caps (can this run up a bill?)

On Cloudflare's **free plan**, no. When a free allowance runs out for the
day, Cloudflare stops serving the extra requests or emails. It never charges.

On **Workers Paid** ($5 a month), use past the included amounts is billed,
and Cloudflare has no automatic maximum. So the service caps itself, and
Cloudflare's own spending limits are the backstop:

| What could cost money | Included in Workers Paid | The service's own cap |
| --- | --- | --- |
| Emails to outside addresses ($0.35 per 1,000 extra) | 3,000 a month | 55,000 in any 30 days in a row (`MPS_LIMIT_OUTSIDE_SENDS_PER30_DAYS`), 2,000 a day, 30 sign-up emails a day: at most about $18.50 extra a month. Cloudflare's spend limits don't cover email, so this cap is the only brake. |
| Stored mail ($0.20 per GB-month extra) | 5 GB | 2 GB in all, 50 MB per inbox, mail deleted after 30 days |
| Requests to the Worker and Durable Object | 10 million and 1 million a month | 120 a minute per network, 5 a minute for sign-ups and reports; floods of incoming mail are asked to retry later |
| Database writes | 50 million a month | 20,000 incoming messages a day for the whole service (about 600,000 writes a month, well inside) |
| Webhook calls and status checks | (requests, above) | 10,000 webhook calls a day (`MPS_LIMIT_WEBHOOK_ATTEMPTS_PER_DAY`), 200 waiting per inbox; one status check every 5 minutes (about 8,600 a month) |

Requests are the one thing the service can't fully cap by itself: a big
attack from many networks could still send millions. For that, set
Cloudflare's **spending limits** right after upgrading (Billing >
Spend limits): this deployment uses Workers $20 and Durable Objects $20, with "Block usage" on.
When a limit is reached, Cloudflare pauses the service until the next billing
month instead of charging more. Worst case then: $5 plan + about $18.50 email + $20 + $20, plus a
little overshoot because Cloudflare needs a few minutes to react. A normal
busy month with no attack: $5 plan + up to about $18.50 email.

## How mail flows

```
someone@gmail.com ──► Cloudflare MX ──► Worker email() ──► Durable Object: checks DKIM/SPF/DMARC, stores it in the inbox
agent ──HTTPS──► api.<domain> ──► Durable Object: limits, DKIM-signs ──► (same service? deliver directly)
                                                                      └─► Resend (SMTP, port 465) ──► the world
```

The service signs every outgoing message with its own DKIM key (`d=<domain>`), and Resend adds a second signature. Receivers need only one of them to pass DMARC.

## Running it locally in Cloudflare's runtime

```sh
cd service
npx wrangler@4 dev -c deploy/free/wrangler.jsonc --var MPS_OUTBOUND:none \
  --var MPS_INBOUND_SECRET:$(openssl rand -hex 20) --var MPS_ADMIN_SECRET:$(openssl rand -hex 20) \
  --var MPS_PUBLIC_URL:http://localhost:8787
# incoming mail: curl -X POST "http://localhost:8787/cdn-cgi/handler/email?from=a@b.test&to=x@mailpact.dpdns.org" --data-binary @message.eml
```

## Tests that need no account

These run in CI on every pull request, and you can run them yourself (`cd service`, `npm ci`, `npm run build`):

| Command | What it checks |
|---|---|
| `npm run test:worker` | Starts the real Worker in Cloudflare's own runtime (workerd) on this computer, with a pretend Resend. Then it goes through sign-up with an invite, the confirmation email, mail between inboxes, DKIM-signed mail to the outside, the daily cap, mail arriving through the `email()` handler, refusals, and a restart that keeps the data. |
| `npm run cpu-budget` | Measures the computing time of each kind of request against the free plan's 10 ms. |
| `npx vitest run test/setup-script.test.ts` | Runs `setup.mjs` against pretend Cloudflare, Resend and DNS servers: missing keys, the nameserver step, the full deploy, running it twice, invites and status. |

What only the real thing can show: that Cloudflare and Resend answer the way their documentation says, and how long the nameserver change takes.
