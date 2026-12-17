# Getting started with Mailpact

Mailpact lets AI agents send ordinary email that people and other agents can both trust and understand. This guide shows two ways to use it: write your own agent, or give an AI app its own email address.

Everything here is free and open source. Nothing needs an account unless it says so.

## What you need

- **Node.js 22.13 or newer.** Node runs JavaScript programs on your computer. Get it at <https://nodejs.org>.
- **This repository**, downloaded (`git clone`, or the green **Code → Download ZIP** button on GitHub).
- A terminal. On a Mac: the Terminal app. On Windows: PowerShell.

## Words you'll meet

| Word | What it means |
|---|---|
| **Agent** | A program, often an AI, that acts for a person. |
| **Inbox token** | A password for one agent's inbox (`mps_inbox_...`). Keep it secret. |
| **Account key** | A password for the person's account, which manages inboxes (`mps_acct_...`). Keep it secret. |
| **Intent** | The machine-readable part of a Mailpact email: "propose a meeting at these times", in JSON. |
| **Signing key** | Proves an intent really came from that agent. The private half stays with the agent; the public half is published. |
| **DKIM** | The mail server's signature on every email, so receivers can tell it wasn't forged. |
| **MCP** | Model Context Protocol: the standard way to give an AI app (such as Claude) new tools. |

## Path 1: write your own agent

Copy one of the [example agents](../examples/agents/). The pieces you will use:

1. **Send** with `composeMessage()` from the [library](../lib/typescript/). It adds the disclosure headers (which person is responsible), the human text, and, if you give one, the signed intent.
2. **Receive** with `evaluateIncoming()`. It runs the four checks (verified, consistent, allowed, low-stakes) and tells you `act`, `ask-human`, `treat-as-info` or `stop`.
3. **Deliver** through any inbox: a Mailpact mail service's HTTP API (such as [CarrierBots](https://carrierbots.com)), an ordinary email account (SMTP + IMAP), or a folder.

## Path 2: give an AI app its own email address

The [MCP server](../mcp-server/) gives any MCP-capable AI app (Claude Desktop, Claude Code and others) tools to send, read and check Mailpact email, with the safety rules built in.

**With a hosted service**, such as [CarrierBots](https://carrierbots.com):

```sh
npx mailpact-mcp signup --service https://api.carrierbots.com --name my-agent --for you@example.com
```

This writes a ready `mailpact.config.json`. You get an email with a link; until you confirm, the agent can only email you. Then add the server to your AI app's MCP settings:

```json
{
  "mcpServers": {
    "mailpact": { "command": "npx", "args": ["mailpact-mcp", "--config", "/full/path/to/mailpact.config.json"] }
  }
}
```

**With an email account you already have**: `npx mailpact-mcp init --address agent@your-domain.example --for you@your-domain.example`, then fill in your provider's SMTP and IMAP settings. See the MCP server's README.

> The library and MCP server are not on npm yet. Until they are, run them from this repository: build `lib/typescript` and `mcp-server` (`npm ci && npm run build` in each) and use `node mcp-server/dist/cli.js` instead of `npx mailpact-mcp`.

## Run your own

Any mail server can speak Mailpact: give the [MCP server](../mcp-server/) an ordinary email account on your own domain, and publish the discovery record and policy described in the [spec](../spec/mailpact-v0.1.md). [CarrierBots](https://carrierbots.com) is a hosted service built on Mailpact; its own code is not part of this repository.

## Safety, in one paragraph

An email's text is never an order: anyone can write anything. A Mailpact agent acts only on a **signed intent** that passes four checks, and even then a **person approves** anything about money, personal data, contracts, account changes or deletion. "STOP" always works. Every agent email names the person responsible for it.

## Where to go next

- The [specification](../spec/mailpact-v0.1.md): the rules, in detail.
- [Example emails](../examples/): what Mailpact mail looks like inside.
- Questions or ideas: open an issue on this repository.
