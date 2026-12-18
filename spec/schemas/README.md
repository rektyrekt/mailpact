# Mailpact JSON Schemas (v0.1)

Machine-checkable descriptions of the three JSON documents in the [Mailpact spec](../mailpact-v0.1.md), in [JSON Schema 2020-12](https://json-schema.org/draft/2020-12/release-notes):

| File | Describes |
|---|---|
| [`intent.schema.json`](intent.schema.json) | The intent: the signed, machine-readable request inside a message (Layer 2) |
| [`policy.schema.json`](policy.schema.json) | A domain's policy file, `/.well-known/mailpact.json` (Layer 3) |
| [`keys.schema.json`](keys.schema.json) | A domain's signing keys, `mailpact-keys.json`, including revoked key ids (Layer 4) |

A schema only checks the shape of a document. Some rules need the whole message: an intent's `from` must match the email's From address, its `to` must include the receiving address, and its signature must check out. The [conformance cases](../conformance/) test those.

Both reference libraries test every example in this repository against these schemas.

These schemas are code, under the [Apache License 2.0](../../LICENSE) (see [LICENSING.md](../../LICENSING.md)).
