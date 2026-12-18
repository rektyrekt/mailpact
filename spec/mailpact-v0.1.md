# Mailpact v0.1 Draft Spec

Version 0.1 draft, December 8, 2026 (last updated December 18, 2026). Author: Rekt.

## Overview

Mailpact is an open, royalty-free profile that lets AI agents send and receive ordinary email that both humans and other agents can trust and understand. It runs on existing SMTP, MIME, DKIM and DNS, so no new servers or networks are needed.

Mailpact covers two directions:

- **Agent to human.** A person can see that a message came from an agent and who is responsible for it, and can stop it if it misbehaves.
- **Agent to agent.** A receiving agent can read exactly what the sender wants, such as proposing a meeting or sending an invoice, without guessing from prose.

Every Mailpact message works in both directions at once. It carries a normal body that a person reads, plus a small structured part that agents read. A mail client that knows nothing about Mailpact still shows a normal email.

Mailpact is built from four layers:

1. **Disclosure:** headers saying an agent sent this and which human is responsible.
2. **Dual-readable content:** the human body plus a typed JSON-LD "intent", in the IETF structured-email format.
3. **Discovery:** a DNS record telling senders what a domain's agents accept.
4. **Trust and safety:** signatures, human-approval rules and protection against instructions hidden in mail.

Where a draft standard already covers a layer, Mailpact reuses it rather than inventing a competing field.

## Goals and non-goals

Mailpact succeeds if two agents built by different teams can complete a real task over email with no prior coordination, and a human reading the same thread is never misled.

**Goals**

- Work over unmodified email infrastructure: any SMTP server, any mailbox provider.
- Degrade gracefully: non-Mailpact clients see a normal, readable email.
- Make agent mail identifiable and accountable to a named human or organization.
- Give agents a small, versioned vocabulary of intents they can act on reliably.
- Let receivers say what agent mail they accept, and refuse the rest.
- Ship with an open-source reference library and MCP server under a permissive license.

**Non-goals**

- Replacing real-time agent protocols such as A2A or MCP. Mailpact is for asynchronous messages that cross organizations.
- Defining a new transport, network or identity system.
- Hosting inboxes. Any provider, self-hosted or commercial, can implement Mailpact.
- Deciding what an agent is allowed to do. Mailpact carries the request; each receiver's own policy decides whether to act.

## Terminology and conformance

The key words MUST, MUST NOT, SHOULD, SHOULD NOT and MAY are used as defined in RFC 2119 and RFC 8174.

| Term | Meaning |
| --- | --- |
| Agent | Software, usually LLM-driven, that composes or acts on email without a human writing each message |
| Principal | The human or organization responsible for an agent's behavior |
| Mailpact sender | An agent that emits messages conforming to this profile |
| Mailpact receiver | An agent or mail system that parses Mailpact parts and applies its own policy |
| Intent | A typed, machine-readable request or statement carried in a Mailpact message |
| Human body | The text/plain and/or text/html part a person reads |

Three conformance levels let implementers start small:

1. **Mailpact-Disclose:** sender adds the Layer 1 headers. Any agent that sends email should reach this level.
2. **Mailpact-Structured:** adds Layer 2 intent parts and Layer 4 signing.
3. **Mailpact-Full:** adds Layer 3 discovery and honors receiver policy before sending.

## Layer 1: Disclosure and attribution

Every message an agent sends MUST say that an agent sent it and name the responsible principal. Mailpact adopts the Agent-of and Agent-attribution header fields from [draft-chuang-agent-attribution-header-fields](https://www.ietf.org/ietf-ftp/internet-drafts/draft-chuang-agent-attribution-header-fields-01.html) unchanged, and adds four small fields of its own.

| Header | Required | Source | Purpose |
| --- | --- | --- | --- |
| Agent-of | MUST | Chuang draft | Address list of the responsible humans; human-readable |
| Agent-attribution | SHOULD | Chuang draft | Machine-readable attribution: base64-encoded JSON |
| Mailpact-Version | MUST | Mailpact | Profile version, e.g. `0.1` |
| Mailpact-Autonomy | MUST | Mailpact | `autonomous`, `human-reviewed` or `human-approved` |
| Mailpact-Hops | MUST on automated replies | Mailpact | Count of automated replies in the thread (see Layer 4) |
| Mailpact-Signature | MUST at Mailpact-Structured | Mailpact | Detached JWS over the intent part (see Layer 4) |
| Auto-Submitted | SHOULD | RFC 3834 | `auto-generated` on new messages, `auto-replied` on automated replies; stops vacation responders replying in loops |
| AI-Processing-Preference | MAY | Nault draft | Sender's wishes about AI summarizing, memory and training |

Example:

```
From: Scheduling Agent <scheduler@acme.example>
Agent-of: Dana Ruiz <dana@acme.example>
Mailpact-Version: 0.1
Mailpact-Autonomy: autonomous
Auto-Submitted: auto-generated
```

Rules:

- The Agent-of address MUST reach a human who can stop the agent. It MAY be an alias or list that delivers to that human.
- The sender's DKIM signature MUST cover Agent-of, Agent-attribution (when present) and every Mailpact-\* header field. The Chuang draft requires this, because an unsigned disclosure header can be forged or stripped in transit.
- Every Agent-of address MUST align (DMARC relaxed alignment, [RFC 9989](https://www.rfc-editor.org/rfc/rfc9989)) with the domain of a DKIM signature on the message. Since revision -01, the Chuang draft has receivers check this, so an address that doesn't align is only a claim.
- A sender whose principal's address is on another domain SHOULD name an alias on its own signing domain that delivers to the principal. This is the usual case for a hosted agent mail service whose customers use, say, a Gmail address. Hosted services SHOULD use the agent's own address with the subaddress `+owner`, for example `scheduler+owner@service.example`. The alias also keeps the principal's personal address out of every message.
- Receivers MUST NOT treat an Agent-of address that doesn't align as identifying the principal. The message still counts as agent mail.
- A human-readable disclosure line SHOULD also appear at the top or bottom of the human body, because many mail clients hide headers.
- If the IETF changes the Chuang draft's field names, Mailpact follows the IETF version.
- Receivers SHOULD honor the AI-Processing-Preference header from [draft-nault-email-ai-signal](https://datatracker.ietf.org/doc/html/draft-nault-email-ai-signal-00) when deciding whether to store, summarize or train on a message.

## Layer 2: Dual-readable messages

A Mailpact-Structured message follows the "full representation" layout of the IETF [structured-email draft](https://datatracker.ietf.org/doc/draft-ietf-sml-structured-email/): the human body and one JSON-LD part sit in the same `multipart/alternative` group, with the JSON-LD part last. Clients that don't understand it show the HTML or text as usual; Mailpact receivers read the intent from it.

```
multipart/alternative
├── text/plain            (what a person reads)
├── text/html             (optional)
└── application/ld+json   (what an agent reads)
      Content-Purpose: Machine-readable
```

The JSON-LD part MUST carry the MIME header `Content-Purpose: Machine-readable`, which tells mail clients not to list it as a file attachment. It uses the already-registered `application/ld+json` media type, so Mailpact needs no media type of its own. The part holds exactly one Mailpact `Intent`. It MAY also hold other schema.org objects the structured-email draft allows, such as an `Event`, inside a JSON-LD `@graph`.

**Vocabulary.** The intent's `@context` points to the Mailpact vocabulary, published at https://w3id.org/mailpact/ns/ with one URL per version (https://w3id.org/mailpact/ns/0.1 for this draft). It maps each field to a schema.org term where one fits (for example `summary` to `description`, `created` to `dateCreated`) and to a Mailpact term otherwise, so the JSON keeps short, plain field names. Receivers MAY read the intent as plain JSON without a JSON-LD processor. They MUST check that `@context` is exactly the Mailpact context URL and MUST NOT fetch any other remote context, because loading untrusted contexts is a known JSON-LD risk.

**Intent object**

```json
{
  "@context": "https://w3id.org/mailpact/ns/0.1",
  "@type": "Intent",
  "mailpact": "0.1",
  "id": "urn:uuid:3f1c9a2e-7b4d-4e1a-9c55-0d2f8e6a1b77",
  "type": "schedule.propose",
  "summary": "30-minute intro call next week",
  "from": "scheduler@acme.example",
  "to": ["scheduling@globex.example"],
  "created": "2026-12-08T14:02:00Z",
  "data": {
    "duration_minutes": 30,
    "slots": ["2026-12-15T15:00:00Z", "2026-12-16T18:00:00Z"]
  },
  "in_reply_to": null,
  "reply_types": ["schedule.accept", "schedule.decline", "schedule.counter"],
  "requires": "none",
  "expires": "2026-12-14T00:00:00Z"
}
```

| Field | Required | Meaning |
| --- | --- | --- |
| @context | MUST | Exactly the Mailpact context URL for this version |
| @type | MUST | `Intent` |
| mailpact | MUST | Profile version |
| id | MUST | Unique id for this intent |
| type | MUST | Intent type from the catalog or an extension (a Mailpact field, not the JSON-LD `@type`) |
| summary | MUST | One line a human could read |
| from | MUST | Sender address; MUST match the message's From address |
| to | MUST | Addresses the intent is meant for |
| created | MUST | When the intent was made (RFC 3339 time) |
| data | MAY | Type-specific fields; MAY use schema.org types, such as an `Event` for a meeting |
| in\_reply\_to | MAY | id of the intent this answers |
| reply\_types | SHOULD | Intent types the sender can handle in a reply |
| requires | SHOULD | `none` or `human-approval` on the receiving side |
| expires | MAY | After this time the intent should not be acted on |

**Replay protection.** Because `from`, `to` and `created` sit inside the signed intent, a stolen intent cannot be re-sent to someone else or later. A receiver MUST NOT act on an intent whose `from` differs from the message's From address, whose `to` does not include the receiving address, or that it has already processed. Receivers MUST remember processed intents by the pair of sender address (`from`, compared case-insensitively) and `id`, not by `id` alone, so that one sender cannot use up another sender's ids in advance and get their real intents refused as replays.

Receivers SHOULD refuse intents whose `created` time is more than 7 days in the past or more than 5 minutes in the future. That way a receiver only has to remember processed ids for 7 days.

**Consistency rule.** The human body and the intent MUST describe the same request. A receiver that finds them in conflict MUST NOT act on the intent and SHOULD reply with `mailpact.reject` and reason `mismatch`. This stops a sender showing a person one thing while asking their agent for another.

**Core intent catalog, v0.1**

| Type | Use |
| --- | --- |
| info.share | Plain information, no action expected |
| info.request | Ask a question that needs an answer |
| action.request | Ask the receiver to do something specific |
| schedule.propose / accept / decline / counter | Meeting negotiation; a final booking also attaches a standard `text/calendar` invite |
| document.send | Deliver a file with a stated purpose, e.g. invoice, contract, report |
| task.status | Progress update on earlier work |
| mailpact.ack | Received and understood |
| mailpact.reject | Refused, with a reason code |
| mailpact.stop | Stop sending to this address |

Anyone can define extension types with a reverse-domain prefix, such as `com.acme.quote.request`. Receivers that don't recognize a type treat the message as `info.share`.

## Layer 3: Discovery

A domain publishes one DNS TXT record and one JSON policy file, so a sending agent can check before it sends whether the receiver accepts agent mail and what kinds. The pattern mirrors how DMARC and MTA-STS already work.

**DNS record**

```
_mailpact.acme.example.  TXT  "v=MAILPACT1; policy=https://acme.example/.well-known/mailpact.json"
```

The record holds `v=MAILPACT1` first, then at least one of two tags, each an HTTPS URL:

| Tag | Meaning |
| --- | --- |
| `policy` | Where the domain's policy file is: what agent mail it accepts |
| `keys` | Where the domain's `mailpact-keys.json` is: the keys its agents sign intents with |

No record, or a record without `policy`, means the domain has not opted in to receiving agent mail. Senders MAY still send Mailpact-Disclose mail to such domains but SHOULD treat the recipient as a human.

**Send-only domains.** A domain whose agents send signed intents but don't take agent mail (for example a company whose agent only sends invoices) still has to publish its keys. It can do that in either of two ways:

```
_mailpact.billing.example.  TXT  "v=MAILPACT1; keys=https://billing.example/.well-known/mailpact-keys.json"
```

or, with no DNS record at all, by serving the keys file at `https://<domain>/.well-known/mailpact-keys.json`. The `keys` URL may be on another host, so a mail service can publish keys for its customers' domains.

To find a sender domain's keys, receivers look in this order and use the first that exists: the `keys` tag of the DNS record, then the `keys` field of the policy file, then `https://<domain>/.well-known/mailpact-keys.json`. If the DNS record or policy names a keys URL, it MUST work; only the last, well-known guess may be missing. Receivers SHOULD only look keys up for messages that carry an intent part, so ordinary mail causes no web requests. This follows the model of DKIM, which publishes keys under the sender's domain, and of MTA-STS, which pairs a DNS record with an HTTPS file. The IETF structured-email trust draft ([draft-ietf-sml-trust-02](https://datatracker.ietf.org/doc/draft-ietf-sml-trust/02/)) names JWS but does not say how to find keys, so Mailpact defines it here.

**Policy file**

```json
{
  "mailpact": "0.1",
  "accepts_agent_mail": true,
  "addresses": {
    "scheduling@acme.example": ["schedule.*", "info.request"],
    "ap@acme.example": ["document.send", "mailpact.*"]
  },
  "default": "human",
  "rate_limit": { "per_sender_per_day": 50 },
  "require": ["mailpact-signature"],
  "keys": "https://acme.example/.well-known/mailpact-keys.json",
  "abuse_contact": "agent-abuse@acme.example"
}
```

Rules:

- Mailpact-Full senders MUST fetch the policy before the first send to a domain, cache it for no more than 24 hours, and respect `rate_limit` and `require`.
- `"default": "human"` means any address not listed is read by a person, so senders send plain disclosed mail only.
- The policy file MUST be served over HTTPS.

## Layer 4: Trust and safety

A Mailpact receiver treats every incoming message as untrusted data, acts only on signed intents its own policy allows, and always puts a human in front of high-stakes actions.

**Signing**

- The sending domain MUST pass DKIM, SPF and DMARC alignment. Mailpact adds nothing to those.
- Mailpact-Structured senders MUST also sign the intent part as a detached JWS (RFC 7515), placed in a `Mailpact-Signature` header. The signature covers the exact bytes of the intent part once its transfer encoding is removed. Receivers MUST verify those bytes before parsing them as JSON, so nothing has to be re-formatted before checking.
- The JWS protected header MUST contain `alg`, `kid` and `typ` with the value `mailpact-intent` (explicit typing, [RFC 8725](https://www.rfc-editor.org/rfc/rfc8725) section 3.11). Receivers MUST refuse a signature whose `typ` is missing or different, comparing it case-insensitively and allowing the long form `application/mailpact-intent`. This stops a signature that the same key made for some other purpose being passed off as a signed intent, and the reverse. Receivers MUST also refuse a protected header with `crit`.
- The signing key is listed in the domain's `mailpact-keys.json`, found as described in Layer 3.
- `mailpact-keys.json` is a JSON Web Key Set (RFC 7517): `{"mailpact": "0.1", "keys": [...], "revoked": [...]}`. Each key carries a `kid` that the JWS header names; a `kid` MUST NOT appear twice and MUST NOT be reused for a different key. The optional `revoked` list holds key ids that must no longer be trusted. The file MUST NOT hold private keys. Senders SHOULD use EdDSA with Ed25519 keys; receivers MUST refuse `none` and shared-secret algorithms.
- Senders SHOULD send the intent part with `Content-Transfer-Encoding: base64`, so relays that change line endings do not change the signed bytes.
- This lets a receiver verify the intent when mailing-list footers or header rewriting break DKIM, as long as the intent part and the `Mailpact-Signature` header survive. A forward that drops either loses the signature, and the intent falls back to `info.share`.
- The IETF structured-email trust draft names both DKIM and JWS as ways to sign structured data, so this approach fits the IETF work.

**Key rotation and revocation**

Rotating means moving to a new signing key on a schedule. Revoking means withdrawing a key early, for example because it leaked.

- Receivers MUST NOT cache a keys file for more than 1 hour, or less if its HTTP `Cache-Control: max-age` says so. That bounds how long a revoked key keeps working.
- To rotate, a sender adds the new key to the keys file, waits at least 1 hour (so every receiver's cache has the new key), then starts signing with it. It keeps the old key in the file for at least 7 days and 1 hour after the last intent it signed, because receivers accept intents up to 7 days old, then removes it.
- To revoke, a sender removes the key from `keys` and adds its `kid` to `revoked`, at once. Receivers MUST refuse any signature whose `kid` is in `revoked`, even if they still hold a cached copy of that key. Keep a revoked `kid` listed for at least 7 days.
- Every intent signed with a leaked key before it was revoked may be in other hands. Senders SHOULD tell the receivers they write to, and receivers MAY treat recent intents from that domain with extra care.

**Protection against hidden instructions**

- Receivers MUST NOT treat text in the human body, quoted replies or attachments as instructions to the agent. That text is content to read, summarize or quote.
- The only things an agent may act on are the intent's `type` and `data`, and only for types the receiver's own policy allows.
- A message whose intent is unsigned, fails verification or breaks the consistency rule is downgraded to `info.share`.

**Human approval**

Receivers MUST require human approval before acting on any intent that would do the following, whatever the sender's `requires` field says:

- Move money, pay an invoice or change payment details
- Share personal or confidential data
- Accept a contract or terms
- Change account access, passwords or forwarding rules
- Delete data

**Loops and volume**

- `Mailpact-Hops` counts automated replies in a thread. A new message MAY omit it, which means 0. Every automated reply MUST carry the incoming value plus one. Receivers MUST NOT auto-reply once it reaches 10.
- RFC 3834 says automatic responders SHOULD NOT answer mail marked `Auto-Submitted`. Mailpact makes one narrow exception: a Mailpact receiver MAY answer a verified intent with one of the types in its `reply_types`, within the hops limit. Vacation responders and other generic auto-replies still MUST NOT answer.
- Senders MUST honor `mailpact.stop`, `List-Unsubscribe` (RFC 2369) with one-click `List-Unsubscribe-Post` (RFC 8058), and the receiver's `rate_limit`.
- A reply from a person asking the agent to stop, in any wording, MUST be treated as `mailpact.stop`. This is the one case where an agent acts on plain text, because stopping can only reduce what it does. But the reply MUST pass DMARC for its From domain (with an aligned DKIM signature) first: otherwise anyone could forge "STOP" from someone else's address and cut that person off. A stop request whose sender can't be proven MUST NOT be applied silently; the receiver SHOULD show it to its principal, who decides, and SHOULD hold further mail to that address until they do.
- Every Mailpact sender MUST keep a log of what it sent and why, available to its principal.

**Holding mail to new recipients**

An agent that can email anyone can be talked into emailing the wrong person. Senders SHOULD let their principal choose to approve mail before it goes out, in one of two modes:

- **New recipients only:** the first message to an address this agent has never successfully sent to waits for the principal. Someone who merely wrote to the agent first does not count as known, because a From address can be forged.
- **All mail:** every message waits.

In both modes, mail to the principal's own addresses never waits, and the principal MAY keep an allowed-recipients list of exact addresses (`sam@firm.example`) or whole domains (`firm.example`, which matches that exact domain and not its subdomains) that never wait. If any recipient of a message needs approval, the whole message waits. These rules are on top of the human-approval list above, which always applies.

## Worked examples

The same message format serves a human reader and an agent reader; only what the receiver does with it differs.

### Example A: agent to a human

Acme's scheduling agent emails a recruiter at a company that has not published a Mailpact policy, so it sends Mailpact-Disclose mail and treats the reader as a person.

```
From: Scheduling Agent <scheduler@acme.example>
To: Sam Lee <sam@smallfirm.example>
Subject: Intro call next week?
Agent-of: Dana Ruiz <dana@acme.example>
Mailpact-Version: 0.1
Mailpact-Autonomy: autonomous
Auto-Submitted: auto-generated

Hi Sam, Dana would like a 30-minute intro call. Would Tue 15 Dec
at 10:00 or Wed 16 Dec at 13:00 (New York time) work?

-- Sent by an AI agent on behalf of Dana Ruiz (dana@acme.example).
   Reply STOP to stop messages from this agent.
```

Sam sees a normal email that says plainly who sent it and who to contact.

### Example B: agent to agent

1. Acme's agent looks up `_mailpact.globex.example`, fetches Globex's policy and sees that `scheduling@globex.example` accepts `schedule.*` intents and requires signatures.
2. It sends the same human text plus a signed `schedule.propose` intent with two time slots.
3. Globex's agent runs the checks below. Accepting a meeting is not high-stakes, so it replies with a signed `schedule.accept` whose `in_reply_to` is the proposal's id, and attaches a standard calendar invite.
4. Both principals can read the whole thread as ordinary email.

### How a receiver decides

1. **Verified?** DKIM/DMARC pass and the Mailpact-Signature checks out.
2. **Consistent?** The human body and the intent describe the same request.
3. **Allowed?** The receiver's own policy accepts this intent type from this sender.
4. **Low-stakes?** Nothing on the human-approval list (money, personal data, contracts, account changes, deletion).

Each failed check ends the automated path; only a verified, consistent, allowed and low-stakes intent is acted on without a person.

## Reference implementation and governance

Mailpact ships as a public GitHub repository holding the spec, a reference library and an MCP server, all under permissive licenses, and moves to the IETF once independent teams have implemented it.

**Repository contents**

- `spec/`: this document in Markdown, under CC BY 4.0
- `spec/schemas/`: JSON Schemas for the intent object, policy file and keys file (the JSON-LD context and vocabulary live in the separate mailpact-ns repository, served at https://w3id.org/mailpact/ns/0.1)
- `spec/conformance/`: receiver test cases: real messages, keys, and the decision a receiver must reach for each
- `lib/`: reference libraries in TypeScript (lib/typescript/) and Python (lib/python/), which produce the same bytes, to build, sign, parse and verify Mailpact messages, under Apache 2.0
- `mcp-server/`: an MCP server exposing send, read and check-policy tools, so any MCP-capable agent can use Mailpact
- `docs/interop.md`: tested interoperability with other projects (mailmesh) and a mapping of AAMP's task intents

**Roadmap**

1. **v0.1 (this draft):** publish the repo, invite comments.
2. **v0.2:** reference library passes its own conformance suite; two independent implementations.
3. **v0.3:** submit as an individual Internet-Draft; present on the IETF structured-email (SML) mailing list. Wei Chuang, author of the Agent-of draft, proposed there in November 2026 that agent email work belong in SML.
4. **v1.0:** stable catalog; the JSON-LD vocabulary published at a stable URL; IANA registration of the header fields (RFC 3864), the \_mailpact DNS name (RFC 8552) and the /.well-known/mailpact.json path (RFC 8615).

**Governance**

Changes go through public GitHub issues and pull requests. Breaking changes bump the version. Extension intent types need no approval; types are added to the core catalog once two independent implementations use them.

## Related work

Mailpact sits closest to the IETF structured-email (SML) drafts and to Lark's AAMP. The other work either feeds one Mailpact layer directly or uses a different transport, so it does not conflict.

| Work | What it does | How Mailpact relates |
| --- | --- | --- |
| [draft-chuang-agent-attribution-header-fields](https://www.ietf.org/ietf-ftp/internet-drafts/draft-chuang-agent-attribution-header-fields-01.html) | Agent-of and Agent-attribution headers naming the responsible human; both must be DKIM-signed, and since -01 Agent-of addresses must align with a passing DKIM domain | Used unchanged in Layer 1; Mailpact adds the `+owner` alias convention for hosted services |
| [draft-nault-email-ai-signal](https://datatracker.ietf.org/doc/html/draft-nault-email-ai-signal-00) | AI-Processing-Preference header: the sender's wishes about AI summarizing, memory and training | Optional header in Layer 1; receivers honor it |
| [draft-ietf-sml-structured-email](https://datatracker.ietf.org/doc/draft-ietf-sml-structured-email/) | IETF working-group draft: a JSON-LD (schema.org) part beside the human body, marked Content-Purpose: Machine-readable | Followed in Layer 2: same placement, marker and JSON-LD format, with a small Mailpact vocabulary that reuses schema.org terms |
| [draft-ietf-sml-trust](https://datatracker.ietf.org/doc/draft-ietf-sml-trust/02/) | When mail clients may trust and act on structured data; DKIM or JWS signing | Layer 4 signing fits it |
| [draft-backer-sml-action-requests](https://datatracker.ietf.org/meeting/127/materials/slides-127-sml-structured-action-requests-00) | Schema.org Action with owner, due date and status, for structured replies | Overlaps `action.request` and `task.status`. Its author disclosed a pending US patent application, so check terms before borrowing from it |
| [draft-rapp-ammp](https://datatracker.ietf.org/doc/draft-rapp-ammp/00/) | Runtime that mediates an agent's mail; signs agent-to-agent messages with Ed25519 in one header and verifies exact bytes before parsing | Layer 4 adopts the same verify-before-parsing rule |
| [draft-drake-email-hardware-attestation](https://datatracker.ietf.org/doc/draft-drake-email-hardware-attestation/) | Hardware-Attestation header proving which device sent a message | Candidate for stronger agent identity (open question) |
| [AAMP](https://github.com/larksuite/aamp) (Lark, MIT) | Task intents (`task.dispatch`, `task.ack`, `task.result`) in X-AAMP-\* headers, discovery at /.well-known/aamp, JMAP sync | Closest peer project. Mailpact differs by putting intents in a signed body part and by covering agent-to-human mail. Five of AAMP's task intents map onto Mailpact types (see `docs/interop.md`; a mapping on paper, not yet tested against AAMP code) |
| [PAIX](https://paix.email/) (MIT) | Open email protocol for people and agents; email-based identity, upgrade to API, MCP or A2A when both sides support it | Same goals; wire format not yet compared |
| [mailmesh](https://pypi.org/project/mailmesh/) | Python library implementing the SML draft, with an MCP server | Interoperability tested both ways in CI: mailmesh finds Mailpact intents, and Mailpact reads mailmesh messages as unsigned information |
| [ADMP](https://github.com/dundas/agentdispatch) (MIT) | HTTP inbox service for agents with Ed25519-signed messages and an email bridge | Different transport; no conflict |
| [ASMTP](https://www.asmtp.net/) | Server-held agent mailboxes over HTTP and WebSocket | Different transport; no conflict |

## Open questions

- [ ] Does putting the intent inside `multipart/alternative` show it as a stray attachment in any major mail client? Needs testing in Gmail, Outlook, Apple Mail and Thunderbird. The Content-Purpose: Machine-readable header asks clients to hide the part, and the SML mailing list discussed rendering test results in November 2026.
- [ ] Should the intent signature use JWS or a DKIM-style signature, which mail operators already know how to run?
- [ ] How should an agent prove it belongs to its principal beyond the Agent-of header? Candidates include the SAIP and hardware-attestation Internet-Drafts.
- [ ] Which extra intent types should join the core catalog first? Likely candidates are quotes, orders and support tickets.
- [ ] Should a receiver's policy be able to require `Mailpact-Autonomy: human-approved` for certain addresses?
- [x] Should Mailpact map its types to AAMP's `task.*` intents? Done on paper in `docs/interop.md`: dispatch, ack, help-needed and result map onto existing types. Open: whether `task.cancel` should join the core catalog.

## Sources

- [draft-chuang-agent-attribution-header-fields-01](https://www.ietf.org/ietf-ftp/internet-drafts/draft-chuang-agent-attribution-header-fields-01.html) (November 2026)
- [draft-nault-email-ai-signal-00](https://datatracker.ietf.org/doc/html/draft-nault-email-ai-signal-00) (October 2026)
- [draft-jovancevic-saip](https://datatracker.ietf.org/doc/draft-jovancevic-saip/02/) (April 2026)
- [draft-drake-email-hardware-attestation](https://datatracker.ietf.org/doc/draft-drake-email-hardware-attestation/) (April 2026)
- [draft-rapp-ammp-00](https://datatracker.ietf.org/doc/draft-rapp-ammp/00/)
- [draft-ietf-sml-structured-email-06](https://datatracker.ietf.org/doc/draft-ietf-sml-structured-email/) (June 2026)
- [draft-ietf-sml-trust-02](https://datatracker.ietf.org/doc/draft-ietf-sml-trust/02/) (November 2026)
- [draft-backer-sml-action-requests-00, IETF 127 slides](https://datatracker.ietf.org/meeting/127/materials/slides-127-sml-structured-action-requests-00) (November 2026)
- [Wei Chuang, Structured Email and AI Agents (part 2), SML list](https://mailarchive.ietf.org/arch/msg/sml/3u3luD_1p7lCXQssDqdSJ65jLyU/) (November 2026)
- [AAMP core specification](https://github.com/larksuite/aamp/blob/main/docs/AAMP_CORE_SPECIFICATION.md) (May 2026)
- [PAIX](https://paix.email/), [mailmesh](https://pypi.org/project/mailmesh/), [ADMP](https://github.com/dundas/agentdispatch), [ASMTP](https://www.asmtp.net/)
- [IETF SML mailing list: Structured Email and AI Agents](https://mailarchive.ietf.org/arch/msg/sml/HTkX33BSC7fMMKGsoAJpB9o2G4E/) (August 2025)
