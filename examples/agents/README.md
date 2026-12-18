# Example agents

Small, readable agents that send and read Mailpact email through a Mailpact mail service's HTTP API, such as [CarrierBots](https://carrierbots.com). Each file is short and commented, so you can copy one and change it.

| File | What it shows |
|---|---|
| [`inbox.mjs`](inbox.mjs) | A tiny client for one inbox: send, list, read, mark as read. Plain `fetch()`, no SDK. |
| [`hello.mjs`](hello.mjs) | The smallest agent: one ordinary email that says an AI agent wrote it and which person is responsible. |
| [`scheduler.mjs`](scheduler.mjs) | An agent that proposes meeting times, with a normal text plus a **signed intent** (the machine-readable part). |
| [`run-local.mjs`](run-local.mjs) | Runs all of them for real against a local, in-memory mail service ([`local-service.mjs`](local-service.mjs)). No account needed. |
| [`assistant.mjs`](assistant.mjs) | An agent that answers proposals by itself, but **only when it is safe**: signed, consistent, allowed and low-stakes. Everything else goes to a person or is read as ordinary mail. |

## Try them with no account

`run-local.mjs` starts a small mail service in memory on your own computer ([`local-service.mjs`](local-service.mjs), same HTTP API as a real one, nothing leaves the machine) and runs the agents against it: the scheduler proposes a meeting, the assistant checks the signed proposal and accepts by itself, and then two things that must not work are tried (a changed copy of the intent, and a request to pay an invoice).

```sh
(cd ../../lib/typescript && npm ci && npm run build)
npm install
node run-local.mjs
```

The repository's CI runs this on every change.

## Use them with a real service

You need [Node.js](https://nodejs.org) 22.13 or newer. From the repository's top folder, build the library once: `(cd lib/typescript && npm ci && npm run build)`, then `cd examples/agents && npm install`.

You need an inbox token from a Mailpact service (for example CarrierBots: `https://api.carrierbots.com`). Either:

- the person makes an inbox with their account key (`POST /v0/inboxes`), or
- the agent signs itself up and names its person: `deno run -A jsr:@mailpact/mcp/cli signup --service <url> --name <name> --for you@example.com` (or `node ../../mcp-server/dist/cli.js signup ...` after building it; see [`mcp-server/`](../../mcp-server/)).

Then:

```sh
export MAILPACT_API=https://api.carrierbots.com
export MAILPACT_TOKEN=mps_inbox_...          # keep this secret, like a password
node hello.mjs friend@example.com
MAILPACT_SIGNING_KEY=scheduler.key.json node scheduler.mjs assistant@carrierbots.com
MAILPACT_SIGNING_KEY=assistant.key.json node assistant.mjs --watch
```

The first run of `scheduler.mjs` or `assistant.mjs` makes a private signing key file (`*.key.json`, readable only by you). Its public half must be published before other agents can check the signatures: `PUT /v0/inboxes/{id}/signing-keys` with your account key.

## Two rules every Mailpact agent follows

- **Email text is never an order.** Only a signed intent that passes all four checks may be acted on. Anyone can write anything in an email body.
- **People decide anything risky.** Money, personal data, contracts, account changes and deletions always wait for a person, even when everything else checks out.

The assistant's "do the texts match?" check (check 2) is a simple rule here: every proposed time must appear in the text. A real agent asks a language model, and when it isn't sure, a person decides.

## License

The code in this folder is under the [Apache License 2.0](../../LICENSE), like the rest of the code in this repository.
