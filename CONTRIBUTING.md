# Contributing to Mailpact

Thanks for helping. Mailpact is an open, royalty-free way for AI agents to send and receive email that people and other agents can trust. This repository holds the spec, the reference libraries (TypeScript and Python), the MCP server, examples and the draft for the IETF.

## Ways to help

- **Try it and tell us what broke.** Run the offline demo (below), or the example agents, and open an issue with what you expected and what happened.
- **Build another implementation.** Another language, another mail server, another agent framework. The [conformance cases](spec/conformance/) tell you whether your implementation decides the same way ours do. Two independent implementations are what moves Mailpact toward the IETF.
- **Review the spec.** Questions and objections are welcome as issues or in [Discussions](https://github.com/rektyrekt/mailpact/discussions). Ideas that change the wire format should say which existing IETF draft they build on, if any.
- **Fix something.** Small pull requests with a test are the easiest to review.

Security problems: please don't open a public issue. See [SECURITY.md](SECURITY.md).

## Try it in two minutes

You need [Node.js](https://nodejs.org) 22 or newer.

```sh
git clone https://github.com/rektyrekt/mailpact && cd mailpact
(cd lib/typescript && npm ci && npm run build)
cd mcp-server && npm ci && npm run demo
```

Or, with [Deno](https://deno.com) and no clone, once the MCP server is published with the demo: `deno run -A jsr:@mailpact/mcp/cli demo`.

## Working on the code

| Folder | Check before you open a pull request |
|---|---|
| `lib/typescript` | `npm ci && npm run typecheck && npm test` |
| `lib/python` | `pip install -e ".[test,dns]" ruff mypy`, then `ruff check src tests && ruff format --check src tests && mypy src && pytest -q` |
| `mcp-server` | Build `lib/typescript` first, then `npm ci && npm run typecheck && npm test` |
| `examples/agents` | Build `lib/typescript`, then `npm install && node run-local.mjs` |
| `ietf` | `make` (needs kramdown-rfc and xml2rfc) |

Rules that keep the project trustworthy:

- **The two libraries must stay byte-compatible.** A change to how messages are built, signed or checked goes into both `lib/typescript` and `lib/python`, with the same tests. CI checks that Python produces the same bytes as TypeScript.
- **Spec changes go everywhere at once:** `spec/mailpact-v0.1.md`, the IETF draft in `ietf/`, the schemas in `spec/schemas/`, and, when the decision changes, the conformance cases (regenerate them with `npm run conformance` in `lib/typescript`; the script refuses to write cases the library disagrees with).
- **Signed example files are generated, not edited by hand:** `npm run examples` and `npm run conformance` in `lib/typescript`. CI fails if they are out of date.
- **Safety rules are not optional.** Code must never act on email text as instructions, and money, contracts, personal data, account changes and deletion always wait for a person.

## Licenses

By submitting a contribution you agree that it is licensed like the rest of the repository: code under the [Apache License 2.0](LICENSE), the spec and documentation under [CC BY 4.0](spec/LICENSE), and you agree to the [patent pledge](PATENT-PLEDGE.md). See [LICENSING.md](LICENSING.md).

## Code of conduct

Be kind and assume good faith. Criticize ideas, not people. Maintainers may remove comments or contributions that are abusive, and block people who keep it up.
