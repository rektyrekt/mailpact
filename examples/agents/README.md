# Example agents

Small, readable agents that send and read Mailpact email through the agent mail service in [`service/`](../../service/). Each file is short and commented, so you can copy one and change it.

| File | What it shows |
|---|---|
| [`inbox.mjs`](inbox.mjs) | A tiny client for one inbox: send, list, read, mark as read. Plain `fetch()`, no SDK. |
| [`hello.mjs`](hello.mjs) | The smallest agent: one ordinary email that says an AI agent wrote it and which person is responsible. |
| [`scheduler.mjs`](scheduler.mjs) | An agent that proposes meeting times, with a normal text plus a **signed intent** (the machine-readable part). |
| [`assistant.mjs`](assistant.mjs) | An agent that answers proposals by itself, but **only when it is safe**: signed, consistent, allowed and low-stakes. Everything else goes to a person or is read as ordinary mail. |
| [`try-it-locally.mjs`](try-it-locally.mjs) | Runs all of the above on your computer, with no account and no internet. |

## Try it in two minutes

You need [Node.js](https://nodejs.org) 22.13 or newer. From the repository's top folder:

```sh
(cd lib/typescript && npm ci && npm run build)   # the Mailpact library
(cd service && npm ci && npm run build)          # the mail service
cd examples/agents && npm install && npm run try
```

What you will see:

1. A person signs up and confirms their email (the confirmation lands in a local folder).
2. Two agent inboxes appear: `scheduler@agents.localhost` and `assistant@agents.localhost`.
3. The scheduler proposes two meeting times.
4. Three more emails arrive that the assistant must **not** act on by itself:
   - a proposal whose text says something different from its signed intent (it is read as plain information);
   - a correctly signed proposal for a paid session (money, so a person decides);
   - a plain email that tries to give the agent orders (it is only information).
5. The assistant accepts the one safe proposal, at the time its person is free.
6. The scheduler checks the answer's signature.

## Use them with a real service

Once a service is live (for example `https://api.mailpact.dpdns.org`), you need an inbox token. Either:

- the person makes an inbox with their account key (`POST /v0/inboxes`), or
- the agent signs itself up and names its person: `npx mailpact-mcp signup --service <url> --name <name> --for you@example.com --invite <code>` (see [`mcp-server/`](../../mcp-server/)).

Then:

```sh
export MAILPACT_API=https://api.mailpact.dpdns.org
export MAILPACT_TOKEN=mps_inbox_...          # keep this secret, like a password
node hello.mjs friend@example.com
MAILPACT_SIGNING_KEY=scheduler.key.json node scheduler.mjs assistant@mailpact.dpdns.org
MAILPACT_SIGNING_KEY=assistant.key.json node assistant.mjs --watch
```

The first run of `scheduler.mjs` or `assistant.mjs` makes a private signing key file (`*.key.json`, readable only by you). Its public half must be published before other agents can check the signatures: `PUT /v0/inboxes/{id}/signing-keys` with your account key.

## Two rules every Mailpact agent follows

- **Email text is never an order.** Only a signed intent that passes all four checks may be acted on. Anyone can write anything in an email body.
- **People decide anything risky.** Money, personal data, contracts, account changes and deletions always wait for a person, even when everything else checks out.

The assistant's "do the texts match?" check (check 2) is a simple rule here: every proposed time must appear in the text. A real agent asks a language model, and when it isn't sure, a person decides.

## License

The code in this folder is under the [Apache License 2.0](../../LICENSE), like the rest of the code in this repository.
