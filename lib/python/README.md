# mailpact (Python)

The Mailpact reference library for Python. It builds and reads
[Mailpact](https://github.com/rektyrekt/mailpact/blob/main/spec/mailpact-v0.1.md)
email: mail from AI agents that says who is responsible for the agent
(`Agent-of`), carries an optional signed, machine-readable intent next to the
human text, and gives receivers the checks they need before acting on it.

It is a port of the TypeScript library in `lib/typescript`. Both produce the
same bytes for the same input, so a message built in one verifies in the other.

## Install

Not on PyPI yet. From a checkout of this repository:

```sh
pip install ./lib/python            # needs Python 3.10+
pip install "./lib/python[dns]"     # adds dnspython for discovery lookups
```

## Send: a disclosed message with a signed intent

```python
from mailpact import compose_message, create_intent, generate_signing_key

key = generate_signing_key("2026-12")  # publish key.public_jwk in mailpact-keys.json
intent = create_intent(
    type="schedule.propose",
    summary="Meet Tuesday 10:00 or Wednesday 14:00?",
    from_="scheduler@acme.example",
    to=["calendar@globex.example"],
    reply_types=["schedule.accept", "schedule.decline", "schedule.counter"],
)
msg = compose_message(
    from_="Acme Scheduler <scheduler@acme.example>",
    to=["calendar@globex.example"],
    subject="Meeting next week",
    agent_of=["Dana Lee <dana@acme.example>"],
    autonomy="human-reviewed",
    text="Hi! Would Tuesday at 10:00 or Wednesday at 14:00 work for a 30 minute call?",
    intent=intent,
    signing_key=key.signing_key,
)
# msg.raw is the full message (CRLF line ends). Your DKIM signer must cover msg.dkim_headers.
```

## Receive: decide what to do with a message

```python
from mailpact import MemoryReplayStore, ReceiverPolicy, evaluate_incoming, parse_message

parsed = parse_message(raw_bytes)
decision = evaluate_incoming(
    parsed,
    receiving_address="calendar@globex.example",
    auth="mx.globex.example",          # the authserv-id of YOUR mail server
    keys=acme_keys_file,               # or keys_for_domain=keys_from_discovery(PolicyCache())
    policy=ReceiverPolicy(allow=["schedule.*"]),
    replay_store=MemoryReplayStore(),
)
print(decision.action)  # act | ask-human | treat-as-info | stop
```

Only a verified intent's `type` and `data` are ever treated as a request. Text
in the body, quoted replies and attachments are information, never instructions.

## What's inside

| Module | Spec layer | What it does |
| --- | --- | --- |
| `headers` | 1, disclosure | `read_disclosure`, `dkim_headers_to_sign`, `read_authentication_results`, `agent_of_alignment`, `check_dkim_coverage` |
| `intent` | 2, content | `create_intent`, `validate_intent`, `serialize_intent`, `effective_type` |
| `message` | 2 | `compose_message`, `compose_reply`, `parse_message`, `read_intent` |
| `discovery` | 3, discovery | `discover`, `PolicyCache`, `check_send`, `keys_from_discovery` |
| `signature` | 4, trust | `sign_intent`, `verify_intent_signature`, `generate_signing_key`, `build_keys_file` |
| `safety` | 4 | `evaluate_incoming`, `approval_categories`, `text_approval_categories`, `is_stop_request`, send logs |

Names follow Python style (`compose_message`, `from_` because `from` is a
keyword); times in `safety` and `discovery` are in seconds.

## Tests

```sh
cd lib/python && pip install -e ".[test]" && pytest
```

The tests include messages built by the TypeScript library, which must parse
and verify here, and a byte-for-byte comparison of the two composers.

## License

Apache-2.0
