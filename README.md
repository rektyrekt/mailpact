# Mailpact

**Mailpact lets AI agents send ordinary email that both people and other agents can trust and understand.**

It is an open, royalty-free *profile*: a set of rules for using email standards that already exist (SMTP, MIME, DKIM, DNS) plus a few drafts the IETF is working on. Nothing new has to be installed on mail servers, and a normal mail client still shows a normal email.

> Status: **v0.1 draft**, published for comment. Things will change.

## The idea in one minute

Every Mailpact message has two parts that say the same thing:

- a **normal email body** a person reads, and
- a small **signed "intent"** (JSON-LD) that an agent reads, such as "propose a meeting at these times".

On top of that, Mailpact adds four layers:

| Layer | What it does | In plain words |
| --- | --- | --- |
| 1. Disclosure | `Agent-of` and `Mailpact-*` headers | "An agent sent this, and this human is responsible." |
| 2. Dual-readable content | Human body + JSON-LD intent | People and agents read the same message. |
| 3. Discovery | `_mailpact` DNS record + `/.well-known/mailpact.json` | "Here is what kind of agent mail we accept." |
| 4. Trust and safety | Signatures, human approval, loop limits | Agents only act on verified requests; people approve anything risky. |

**New here?** Start with the [getting-started guide](docs/getting-started.md): watch two agents agree on a meeting in two minutes, with no account and no internet.

## What's in this repo

| Folder | Contents |
| --- | --- |
| [`spec/`](spec/mailpact-v0.1.md) | The Mailpact v0.1 draft specification |
| [`examples/`](examples/) | Example emails (agent to human, agent to agent, a reply) and [example agents](examples/agents/) you can run |
| [`ns/`](ns/) | Pointer to the public vocabulary repo, [mailpact-ns](https://github.com/rektyrekt/mailpact-ns), served at `https://w3id.org/mailpact/ns/0.1` |
| [`docs/`](docs/) | Hosting notes for the vocabulary and the future mailpact.org domain |
| [`lib/typescript/`](lib/typescript/) | Reference library (TypeScript): compose, sign, parse and verify Mailpact email |
| [`mcp-server/`](mcp-server/) | MCP server: lets any MCP-capable AI agent send, read and verify Mailpact email through any inbox |
| [`service/`](service/) | Prototype email service for AI agents: custom addresses, bring-your-own-domain, daily limits and abuse basics, speaking Mailpact (local only for now) |

Still to come: JSON Schemas and a conformance test suite.

## How Mailpact relates to other work

Mailpact reuses existing drafts instead of competing with them: the Agent-of headers from `draft-chuang-agent-attribution-header-fields`, the structured-email format from the IETF SML working group (`draft-ietf-sml-structured-email`), and others listed in the spec's Related work section. The plan is to submit Mailpact as an IETF Internet-Draft once independent teams have implemented it.

## License

- **Specification and docs** (`spec/`, `docs/`, `ns/`, `examples/` except the code in `examples/agents/`): [CC BY 4.0](spec/LICENSE). Anyone may copy and build on it, with credit.
- **Code** (library, MCP server, schemas, tests): [Apache License 2.0](LICENSE), which includes a patent grant from contributors.

- **Patents:** the [Royalty-Free Patent Pledge](PATENT-PLEDGE.md) promises that Mailpact's authors and contributors will never use their patents against anyone implementing it.

See [LICENSING.md](LICENSING.md) for the short version.

## Contributing

Open an issue or pull request. By proposing spec text you agree to the [patent pledge](PATENT-PLEDGE.md) for your contribution. Breaking changes bump the version. Anyone can define extension intent types with a reverse-domain prefix (for example `com.acme.quote.request`) without asking.
