# Moved: the CarrierBots service

The agent email service that used to be in this folder is now **CarrierBots** ([carrierbots.com](https://carrierbots.com)), and its code lives in its own private repository. This repository keeps the open Mailpact standard: the [spec](../spec/), the [library](../lib/typescript/), the [MCP server](../mcp-server/) and the [example agents](../examples/agents/). Older versions of the service are still in this repository's history.

One file stays here on purpose: [`deploy/ses/bootstrap.sh`](deploy/ses/bootstrap.sh), the one-time AWS CloudShell script for CarrierBots custom domains. CloudShell downloads it from this public address, which a private repository can't serve:

```
curl -fsSL https://raw.githubusercontent.com/rektyrekt/mailpact/main/service/deploy/ses/bootstrap.sh | bash
```

It only lets the private CarrierBots repository's GitHub Actions (main branch) set up Amazon SES. Read it before running it.
