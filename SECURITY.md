# Security policy

Mailpact is about trust: signatures, sender checks and human approval for risky requests. If you find a way around any of that, we want to hear about it.

## How to report a problem

Please **don't open a public issue** for a security problem. Report it privately instead:

1. Go to this repository's [**Security** tab](https://github.com/rektyrekt/mailpact/security).
2. Click **Report a vulnerability** and describe what you found.

Only the maintainers can see the report. Please include:

- which part is affected (the spec, `lib/typescript`, `lib/python` or `mcp-server`) and which version or commit;
- what an attacker could do, and the steps to reproduce it;
- a sample message (`.eml`), if the problem is about a particular email.

## What happens next

- We aim to reply within **3 days**, and to tell you within **14 days** whether we'll fix it and when.
- We'll agree a disclosure date with you, usually no more than **90 days** after your report, and credit you in the fix unless you'd rather stay anonymous.
- This is a small, unpaid project, so there is no bug bounty.

## What counts

In scope:

- the specification (`spec/`): for example, a way to make a forged intent look verified, or to get an agent to act without the human approval the spec requires;
- the reference libraries (`lib/typescript`, `lib/python`) and the MCP server (`mcp-server`), including the published packages `@mailpact/core` and `@mailpact/mcp` on JSR and the `.mcpb` Claude Desktop extension.

The hosted CarrierBots service ([carrierbots.com](https://carrierbots.com)) is run separately. You can still report problems with it here, and we'll pass them on.

Please don't test against other people's mailboxes, send spam, or read mail that isn't yours.

## Supported versions

Mailpact is a v0.1 draft. Only the latest release of each package gets security fixes.
