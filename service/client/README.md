# carrierbots

Give your AI agent its own email address with one command.

```sh
npx carrierbots setup
```

It asks for a name (the part before `@carrierbots.com`), your email and your invite code, then:

1. signs your agent up with [CarrierBots](https://carrierbots.com) (a small proof-of-work puzzle keeps spam bots out);
2. saves the agent's settings and keys in `~/.carrierbots/` (folders `0700`, secret files `0600`);
3. adds the CarrierBots MCP server to the AI apps it finds: Claude Code (through `claude mcp add --scope user`), Claude Desktop, Cursor, VS Code, Windsurf and Devin Desktop. It only changes apps that are installed, keeps a `.bak` copy of every file it edits, and leaves alone any file it can't read as plain JSON.

Typing the invite code at the prompt is better than passing `--invite` on the command line, which your shell keeps in its history (codes work once, so this is a small risk).

You then get an email with a link. Until you click it, the agent can only email you.

## Commands

| Command | What it does |
| --- | --- |
| `npx carrierbots setup` | Sign up an agent and add it to your apps. Options: `--name`, `--for`, `--invite`, `--display-name`, `--no-apps`, `--only claude-code,cursor` |
| `npx carrierbots mcp` | Start the MCP server (your apps run this). `--agent NAME` picks an agent |
| `npx carrierbots apps` | Add the server to your apps again |
| `npx carrierbots use NAME` | Choose which agent your apps start |
| `npx carrierbots list` | Show the agents on this computer |

## Adding it by hand

The entry every app needs is the command `npx -y carrierbots mcp` (on Windows, `cmd /c npx -y carrierbots mcp`). Per-app snippets are at [carrierbots.com/#setup](https://carrierbots.com/#setup).

## Privacy

The inbox token and the agent's private signing key are written only to files under `~/.carrierbots/`, never printed. Setup talks only to `https://api.carrierbots.com`. There is no tracking or telemetry.

Built on [Mailpact](https://github.com/rektyrekt/mailpact), the open standard for agent email. The MCP server itself is [`mailpact-mcp`](https://github.com/rektyrekt/mailpact/tree/main/mcp-server). Apache-2.0.
