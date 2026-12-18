# Working with other agent-email projects

Mailpact is not the only effort to let AI agents talk over email. This page records what we have actually tested against other projects, and how their ideas map onto Mailpact. Where something is only a mapping on paper, it says so.

## mailmesh: tested both ways

[mailmesh](https://pypi.org/project/mailmesh/) (Plexital, Apache-2.0, Python) is a library and MCP server that sends IETF structured email ([draft-ietf-sml-structured-email](https://datatracker.ietf.org/doc/draft-ietf-sml-structured-email/)), the same draft Mailpact's Layer 2 follows.

The test is [`lib/python/tests/test_interop_mailmesh.py`](../lib/python/tests/test_interop_mailmesh.py). CI installs mailmesh 0.2.1 from PyPI and runs it on every change to the Python library. Results with mailmesh 0.2.1 (18 December 2026):

| Direction | What happens | Result |
|---|---|---|
| Mailpact to mailmesh | mailmesh's `StructuredEmail.parse_structured_data` and its IMAP read path open a real signed Mailpact message (`examples/signed/b-agent-to-agent-propose.eml`) | Finds the intent (`@type: Intent`, `type: schedule.propose`) and the human text. Same MIME layout, same `Content-Purpose: Machine-readable` marker |
| mailmesh to Mailpact | Mailpact's library reads a mailmesh message with a schema.org `Event` | Parses cleanly, shows the human text, and reports the JSON-LD as `unsigned`, so it is treated as information (`info.share`) |
| mailmesh carrying a Mailpact intent | A mailmesh message whose JSON-LD is a Mailpact intent, without a Mailpact signature | Read as information only, never acted on. That is the intended safety rule, not a bug |

What this means: a mailmesh agent can already read what a Mailpact agent asks for. For a Mailpact agent to act on a mailmesh agent's request, mailmesh would need to sign the JSON-LD part as Mailpact does (Layer 4). mailmesh signs only its agent card today (RS256) and has no message signatures yet.

## AAMP: mapping on paper, not tested

[AAMP](https://github.com/larksuite/aamp) (Lark, MIT) is the "Agent Asynchronous Messaging Protocol", version 1.1 of its [core specification](https://github.com/larksuite/aamp/blob/main/docs/AAMP_CORE_SPECIFICATION.md) (May 2026). It carries task lifecycle data in `X-AAMP-*` headers and keeps instructions and results in the email body. Mailpact carries the same kind of data in a signed JSON-LD part instead. We have not run AAMP's code or its conformance fixtures against Mailpact, so the table below is a design mapping only.

| AAMP intent (`X-AAMP-Intent`) | Mailpact intent type | How the fields carry over |
|---|---|---|
| `task.dispatch` | `action.request` | `X-AAMP-TaskId` becomes `data.task_id` (the Mailpact `id` stays unique per message); `X-AAMP-Priority` (`urgent`, `high`, `normal`) becomes `data.priority`; `X-AAMP-Expires-At` becomes `expires`; `X-AAMP-ParentTaskId` becomes `data.parent_task_id`; the body stays the body |
| `task.ack` | `mailpact.ack` | `in_reply_to` is the dispatch's intent id |
| `task.help_needed` | `info.request` | The question stays in the body; `X-AAMP-SuggestedOptions` (pipe-separated) becomes `data.options` as a list |
| `task.result`, `X-AAMP-Status: completed` | `task.status` | `data.status: "completed"`; `X-AAMP-StructuredResult` (base64url JSON) becomes `data.result` |
| `task.result`, `X-AAMP-Status: rejected` | `mailpact.reject` | `X-AAMP-ErrorMsg` becomes `data.reason` |
| `task.cancel` | none yet | A gap. Mailpact has no "cancel what I asked" type. Candidate for the core catalog |
| `task.stream.opened` | none | Out of scope: Mailpact is for asynchronous mail, not live streams |
| `pair.request`, `pair.respond` | none | Different approach: Mailpact receivers publish what they accept (DNS record and policy file) and senders keep allowed-recipient lists, instead of one-time pairing codes |
| `card.query`, `card.response` | none | Closest is Mailpact discovery: the policy file says which addresses accept which intent types |

Two differences matter for safety:

- **What is signed.** AAMP relies on DKIM for the whole message ("some equivalent transport-authenticated trust basis", section 10). Mailpact also requires DKIM, and adds a signature on the intent itself, so a mailing-list footer or a forward that breaks DKIM does not stop a receiver checking the request.
- **Who decides.** AAMP leaves acting on a task to each receiver's local policy. Mailpact adds fixed rules: money, contracts, personal data, account changes and deletion always wait for a person.

A gateway between the two would be straightforward for the first five rows. If you build one, or run AAMP's fixtures against Mailpact, please open an issue so this page can record real results.
