# Example messages

| File | What it shows |
| --- | --- |
| `a-agent-to-human.eml` | Mailpact-Disclose: an agent emails a person whose domain has no Mailpact policy. Plain text, disclosure headers, unsubscribe headers. |
| `b-agent-to-agent-propose.eml` | Mailpact-Structured: a human-readable body plus a signed `schedule.propose` intent in an `application/ld+json` part. |
| `c-agent-to-agent-accept.eml` | The receiving agent's automated `schedule.accept` reply, with `Mailpact-Hops: 1` and `Auto-Submitted: auto-replied`. |
| `intent-*.json` | The intent objects from B and C on their own. |

The `Mailpact-Signature` values are placeholders, not real signatures, and DKIM headers are left out. Real signed examples will come with the reference library.
