---
title: "Mailpact: A Profile for Email Sent and Read by AI Agents"
abbrev: "Mailpact"
category: exp
docname: draft-rekt-mailpact-00
submissiontype: IETF
number:
date:
consensus: false
v: 3
area: "Applications and Real-Time"
keyword:
 - email
 - AI agents
 - structured email
 - JSON-LD
 - DKIM
venue:
  github: "rektyrekt/mailpact"

author:
 -
    fullname: "Rekt"
    organization: "Mailpact project"
    email: "TODO: author's real name and email before submission"

normative:
  RFC2119:
    title: "Key words for use in RFCs to Indicate Requirement Levels"
    author: {initials: S., surname: Bradner, fullname: Scott Bradner}
    date: 1997-03
    seriesinfo: {BCP: 14, RFC: 2119, DOI: 10.17487/RFC2119}
  RFC8174:
    title: "Ambiguity of Uppercase vs Lowercase in RFC 2119 Key Words"
    author: {initials: B., surname: Leiba, fullname: Barry Leiba}
    date: 2017-05
    seriesinfo: {BCP: 14, RFC: 8174, DOI: 10.17487/RFC8174}
  RFC5322:
    title: "Internet Message Format"
    author: {initials: P., surname: Resnick, fullname: Pete Resnick, role: editor}
    date: 2008-10
    seriesinfo: {RFC: 5322, DOI: 10.17487/RFC5322}
  RFC2045:
    title: "Multipurpose Internet Mail Extensions (MIME) Part One: Format of Internet Message Bodies"
    author:
      - {initials: N., surname: Freed, fullname: Ned Freed}
      - {initials: N., surname: Borenstein, fullname: Nathaniel Borenstein}
    date: 1996-11
    seriesinfo: {RFC: 2045, DOI: 10.17487/RFC2045}
  RFC2046:
    title: "Multipurpose Internet Mail Extensions (MIME) Part Two: Media Types"
    author:
      - {initials: N., surname: Freed, fullname: Ned Freed}
      - {initials: N., surname: Borenstein, fullname: Nathaniel Borenstein}
    date: 1996-11
    seriesinfo: {RFC: 2046, DOI: 10.17487/RFC2046}
  RFC6376:
    title: "DomainKeys Identified Mail (DKIM) Signatures"
    author:
      - {initials: D., surname: Crocker, fullname: Dave Crocker, role: editor}
      - {initials: T., surname: Hansen, fullname: Tony Hansen, role: editor}
      - {initials: M., surname: Kucherawy, fullname: Murray Kucherawy, role: editor}
    date: 2011-09
    seriesinfo: {STD: 76, RFC: 6376, DOI: 10.17487/RFC6376}
  RFC9989:
    title: "Domain-Based Message Authentication, Reporting, and Conformance (DMARC)"
    author:
      - {initials: T., surname: Herr, fullname: Todd Herr, role: editor}
      - {initials: J., surname: Levine, fullname: John Levine, role: editor}
    date: 2026-05
    seriesinfo: {RFC: 9989, DOI: 10.17487/RFC9989}
  RFC3339:
    title: "Date and Time on the Internet: Timestamps"
    author:
      - {initials: G., surname: Klyne, fullname: Graham Klyne}
      - {initials: C., surname: Newman, fullname: Chris Newman}
    date: 2002-07
    seriesinfo: {RFC: 3339, DOI: 10.17487/RFC3339}
  RFC3834:
    title: "Recommendations for Automatic Responses to Electronic Mail"
    author: {initials: K., surname: Moore, fullname: Keith Moore}
    date: 2004-08
    seriesinfo: {RFC: 3834, DOI: 10.17487/RFC3834}
  RFC5234:
    title: "Augmented BNF for Syntax Specifications: ABNF"
    author:
      - {initials: D., surname: Crocker, fullname: Dave Crocker, role: editor}
      - {initials: P., surname: Overell, fullname: Paul Overell}
    date: 2008-01
    seriesinfo: {STD: 68, RFC: 5234, DOI: 10.17487/RFC5234}
  RFC7515:
    title: "JSON Web Signature (JWS)"
    author:
      - {initials: M., surname: Jones, fullname: Michael B. Jones}
      - {initials: J., surname: Bradley, fullname: John Bradley}
      - {initials: N., surname: Sakimura, fullname: Nat Sakimura}
    date: 2015-05
    seriesinfo: {RFC: 7515, DOI: 10.17487/RFC7515}
  RFC9111:
    title: "HTTP Caching"
    author:
      - {initials: R., surname: Fielding, fullname: Roy T. Fielding, role: editor}
      - {initials: M., surname: Nottingham, fullname: Mark Nottingham, role: editor}
      - {initials: J., surname: Reschke, fullname: Julian Reschke, role: editor}
    date: 2022-06
    seriesinfo: {STD: 98, RFC: 9111, DOI: 10.17487/RFC9111}
  RFC8725:
    title: "JSON Web Token Best Current Practices"
    author:
      - {initials: Y., surname: Sheffer, fullname: Yaron Sheffer}
      - {initials: D., surname: Hardt, fullname: Dick Hardt}
      - {initials: M., surname: Jones, fullname: Michael B. Jones}
    date: 2020-02
    seriesinfo: {BCP: 225, RFC: 8725, DOI: 10.17487/RFC8725}
  RFC7517:
    title: "JSON Web Key (JWK)"
    author: {initials: M., surname: Jones, fullname: Michael B. Jones}
    date: 2015-05
    seriesinfo: {RFC: 7517, DOI: 10.17487/RFC7517}
  RFC8037:
    title: "CFRG Elliptic Curve Diffie-Hellman (ECDH) and Signatures in JSON Object Signing and Encryption (JOSE)"
    author: {initials: I., surname: Liusvaara, fullname: Ilari Liusvaara}
    date: 2017-01
    seriesinfo: {RFC: 8037, DOI: 10.17487/RFC8037}
  RFC8259:
    title: "The JavaScript Object Notation (JSON) Data Interchange Format"
    author: {initials: T., surname: Bray, fullname: Tim Bray, role: editor}
    date: 2017-12
    seriesinfo: {STD: 90, RFC: 8259, DOI: 10.17487/RFC8259}
  RFC8615:
    title: "Well-Known Uniform Resource Identifiers (URIs)"
    author: {initials: M., surname: Nottingham, fullname: Mark Nottingham}
    date: 2019-05
    seriesinfo: {RFC: 8615, DOI: 10.17487/RFC8615}
  RFC8552:
    title: "Scoped Interpretation of DNS Resource Records through \"Underscored\" Naming of Attribute Leaves"
    author: {initials: D., surname: Crocker, fullname: Dave Crocker}
    date: 2019-03
    seriesinfo: {BCP: 222, RFC: 8552, DOI: 10.17487/RFC8552}
  RFC9110:
    title: "HTTP Semantics"
    author:
      - {initials: R., surname: Fielding, fullname: Roy T. Fielding, role: editor}
      - {initials: M., surname: Nottingham, fullname: Mark Nottingham, role: editor}
      - {initials: J., surname: Reschke, fullname: Julian Reschke, role: editor}
    date: 2022-06
    seriesinfo: {STD: 97, RFC: 9110, DOI: 10.17487/RFC9110}
  RFC2369:
    title: "The Use of URLs as Meta-Syntax for Core Mail List Commands and their Transport through Message Header Fields"
    author:
      - {initials: G., surname: Neufeld, fullname: Grant Neufeld}
      - {initials: J., surname: Baer, fullname: Joshua D. Baer}
    date: 1998-07
    seriesinfo: {RFC: 2369, DOI: 10.17487/RFC2369}
  RFC8058:
    title: "Signaling One-Click Functionality for List Email Headers"
    author:
      - {initials: J., surname: Levine, fullname: John Levine}
      - {initials: T., surname: Herkula, fullname: Tobias Herkula}
    date: 2017-01
    seriesinfo: {RFC: 8058, DOI: 10.17487/RFC8058}
  I-D.chuang-agent-attribution-header-fields:
    title: "Agent Attribution Header Fields"
    author:
      - {initials: W., surname: Chuang, fullname: Wei Chuang}
      - {initials: E., surname: Gustafsson, fullname: Emil Gustafsson}
    date: 2026-11-16
    seriesinfo: {Internet-Draft: draft-chuang-agent-attribution-header-fields-01}
    target: https://datatracker.ietf.org/doc/draft-chuang-agent-attribution-header-fields/01/
  I-D.ietf-sml-structured-email:
    title: "Structured Email"
    author: {initials: H.-J., surname: Happel, fullname: Hans-Joerg Happel}
    date: 2026-06-01
    seriesinfo: {Internet-Draft: draft-ietf-sml-structured-email-06}
    target: https://datatracker.ietf.org/doc/draft-ietf-sml-structured-email/06/
  JSON-LD:
    title: "JSON-LD 1.1"
    author:
      - {initials: G., surname: Kellogg, fullname: Gregg Kellogg, role: editor}
      - {initials: P.-A., surname: Champin, fullname: Pierre-Antoine Champin, role: editor}
      - {initials: D., surname: Longley, fullname: Dave Longley, role: editor}
    date: 2020-07-16
    seriesinfo: {W3C Recommendation: REC-json-ld11-20200716}
    target: https://www.w3.org/TR/json-ld11/

informative:
  RFC3864:
    title: "Registration Procedures for Message Header Fields"
    author:
      - {initials: G., surname: Klyne, fullname: Graham Klyne}
      - {initials: M., surname: Nottingham, fullname: Mark Nottingham}
      - {initials: J., surname: Mogul, fullname: Jeffrey Mogul}
    date: 2004-09
    seriesinfo: {BCP: 90, RFC: 3864, DOI: 10.17487/RFC3864}
  RFC8126:
    title: "Guidelines for Writing an IANA Considerations Section in RFCs"
    author:
      - {initials: M., surname: Cotton, fullname: Michelle Cotton}
      - {initials: B., surname: Leiba, fullname: Barry Leiba}
      - {initials: T., surname: Narten, fullname: Thomas Narten}
    date: 2017-06
    seriesinfo: {BCP: 26, RFC: 8126, DOI: 10.17487/RFC8126}
  RFC7942:
    title: "Improving Awareness of Running Code: The Implementation Status Section"
    author:
      - {initials: Y., surname: Sheffer, fullname: Yaron Sheffer}
      - {initials: A., surname: Farrel, fullname: Adrian Farrel}
    date: 2016-07
    seriesinfo: {BCP: 205, RFC: 7942, DOI: 10.17487/RFC7942}
  RFC8461:
    title: "SMTP MTA Strict Transport Security (MTA-STS)"
    author:
      - {initials: D., surname: Margolis, fullname: Daniel Margolis}
      - {initials: M., surname: Risher, fullname: Mark Risher}
      - {initials: B., surname: Ramakrishnan, fullname: Binu Ramakrishnan}
      - {initials: A., surname: Brotman, fullname: Alex Brotman}
      - {initials: J., surname: Jones, fullname: Janet Jones}
    date: 2018-09
    seriesinfo: {RFC: 8461, DOI: 10.17487/RFC8461}
  RFC8601:
    title: "Message Header Field for Indicating Message Authentication Status"
    author: {initials: M., surname: Kucherawy, fullname: Murray Kucherawy}
    date: 2019-05
    seriesinfo: {RFC: 8601, DOI: 10.17487/RFC8601}
  RFC9562:
    title: "Universally Unique IDentifiers (UUIDs)"
    author:
      - {initials: K., surname: Davis, fullname: Kyzer Davis}
      - {initials: B., surname: Peabody, fullname: Brad Peabody}
      - {initials: P., surname: Leach, fullname: Paul Leach}
    date: 2024-05
    seriesinfo: {RFC: 9562, DOI: 10.17487/RFC9562}
  I-D.ietf-sml-trust:
    title: "Trust in Structured Email"
    date: 2026-11
    seriesinfo: {Internet-Draft: draft-ietf-sml-trust-02}
    target: https://datatracker.ietf.org/doc/draft-ietf-sml-trust/02/
  I-D.nault-email-ai-signal:
    title: "An Email Header Field for AI Processing Preferences"
    date: 2026-10
    seriesinfo: {Internet-Draft: draft-nault-email-ai-signal-00}
    target: https://datatracker.ietf.org/doc/draft-nault-email-ai-signal/00/
  I-D.rapp-ammp:
    title: "Agent-Mediated Mail Protocol"
    seriesinfo: {Internet-Draft: draft-rapp-ammp-00}
    target: https://datatracker.ietf.org/doc/draft-rapp-ammp/00/
  I-D.drake-email-hardware-attestation:
    title: "Hardware Attestation for Email"
    date: 2026-04
    seriesinfo: {Internet-Draft: draft-drake-email-hardware-attestation}
    target: https://datatracker.ietf.org/doc/draft-drake-email-hardware-attestation/
  AAMP:
    title: "AAMP Core Specification"
    author: {org: Lark}
    date: 2026-05
    target: https://github.com/larksuite/aamp/blob/main/docs/AAMP_CORE_SPECIFICATION.md
  MAILPACT-REPO:
    title: "Mailpact: specification, reference library, MCP server and agent mail service"
    date: 2026
    target: https://github.com/rektyrekt/mailpact
  OWASP-LLM01:
    title: "LLM01: Prompt Injection"
    author: {org: OWASP Foundation}
    date: 2025
    target: https://genai.owasp.org/llmrisk/llm01-prompt-injection/

--- abstract

Software agents, many driven by large language models, increasingly send and act on email. Recipients cannot reliably tell such mail from mail a person wrote, and a receiving agent can be steered by instructions hidden in message text. This document specifies Mailpact, a profile of existing email standards for mail sent and read by agents. A Mailpact message names the responsible human using the Agent-of header field, carries a human-readable body together with a signed, machine-readable intent in the structured-email format, and is subject to receiver rules that limit automated action to verified, consistent, permitted and low-risk requests. Domains can publish which agent mail they accept through a DNS record and a policy document. Mailpact requires no changes to mail transport.

--- note_Note_to_Readers

*RFC Editor: please remove this note before publication.*

This is a first draft, not yet submitted. Comments are welcome; the SML working group mailing list (sml@ietf.org) is where agent email has been discussed so far.

--- middle

# Introduction

Agents are programs that compose or act on email without a person writing each message. They schedule meetings, answer support questions, send invoices and negotiate with other agents. Two problems follow.

First, a person who receives agent mail cannot tell that it came from an agent, or who to contact when it misbehaves. {{I-D.chuang-agent-attribution-header-fields}} addresses this with the Agent-of header field.

Second, a receiving agent that reads free text can be manipulated: text written by a sender, or quoted from someone else, can contain instructions that the agent follows ("prompt injection", see {{OWASP-LLM01}}). An agent also has to guess what the sender wants from prose. {{I-D.ietf-sml-structured-email}} defines how to carry a machine-readable variant of a message's content, but not when an agent may act on it.

Mailpact combines these pieces into one profile with four layers:

1. Disclosure ({{disclosure}}): header fields saying an agent sent the message and which human is responsible.
2. Dual-readable content ({{content}}): the human body plus one typed, signed JSON-LD "intent" carrying the same request.
3. Discovery ({{discovery}}): a DNS record and policy document telling senders what agent mail a domain accepts.
4. Trust and safety ({{safety}}): signing, the receiver's four checks, mandatory human approval for high-stakes actions, and loop and volume limits.

Mailpact does not define a transport, an identity system, or what an agent is allowed to do. Each receiver's own policy decides whether to act; Mailpact makes the request precise, attributable and verifiable.

## Design goals

* Work over unmodified email infrastructure.
* Degrade gracefully: a mail client that knows nothing of Mailpact shows an ordinary, readable message.
* Make agent mail identifiable and accountable to a named human.
* Give agents a small, versioned vocabulary of requests they can act on reliably.
* Let receivers state what agent mail they accept, and refuse the rest.
* Reuse existing and in-progress IETF work rather than define competing fields.

# Conventions and Definitions

The key words "MUST", "MUST NOT", "REQUIRED", "SHALL", "SHALL NOT", "SHOULD", "SHOULD NOT", "RECOMMENDED", "NOT RECOMMENDED", "MAY", and "OPTIONAL" in this document are to be interpreted as described in BCP 14 {{RFC2119}} {{RFC8174}} when, and only when, they appear in all capitals, as shown here.

ABNF is used as defined in {{RFC5234}}, with rules imported from {{RFC5322}}.

Agent:
: Software that composes or acts on email without a human writing or reading each message.

Principal:
: The human or organization responsible for an agent's behavior.

Intent:
: A typed, machine-readable request or statement carried in a Mailpact message ({{intent-object}}).

Human body:
: The text/plain and/or text/html part that a person reads.

Mailpact sender, Mailpact receiver:
: An agent or mail system that produces, or interprets, messages conforming to this profile.

## Conformance Levels

Mailpact-Disclose:
: The sender applies {{disclosure}}. Every agent that sends email SHOULD reach this level.

Mailpact-Structured:
: Additionally, the sender includes an intent ({{content}}) and signs it ({{signing}}).

Mailpact-Full:
: Additionally, the sender performs discovery and honors the receiver's policy ({{discovery}}) before sending.

# Disclosure and Attribution {#disclosure}

Every message an agent sends MUST indicate that an agent sent it and name the responsible principal. Mailpact uses the Agent-of and Agent-attribution header fields of {{I-D.chuang-agent-attribution-header-fields}} unchanged and adds the fields below.

| Field | Requirement | Purpose |
|---|---|---|
| Agent-of | MUST | Responsible humans (address-list) |
| Agent-attribution | SHOULD | Machine-readable attribution (base64 JSON) |
| Mailpact-Version | MUST | Profile version, "0.1" |
| Mailpact-Autonomy | MUST | How much a person was involved |
| Mailpact-Hops | MUST on automated replies | Automated replies so far in the thread ({{loops}}) |
| Mailpact-Signature | MUST at Mailpact-Structured | Detached JWS over the intent ({{signing}}) |
| Auto-Submitted | SHOULD | {{RFC3834}}: "auto-generated", or "auto-replied" on automated replies |
{: title="Header fields of a Mailpact message"}

~~~ abnf
mailpact-version  = "Mailpact-Version:" [FWS] "0.1" [FWS] CRLF
mailpact-autonomy = "Mailpact-Autonomy:" [FWS] autonomy [FWS] CRLF
autonomy          = "autonomous" / "human-reviewed"
                    / "human-approved"
mailpact-hops     = "Mailpact-Hops:" [FWS] 1*3DIGIT [FWS] CRLF
~~~

"autonomous" means no person saw the message before it was sent; "human-reviewed" means a person could have stopped it; "human-approved" means a person approved this exact message.

Rules:

* The Agent-of address MUST reach a human who can stop the agent. It MAY be an alias that forwards to that human.
* The sender's DKIM signature {{RFC6376}} MUST cover Agent-of, Agent-attribution (when present) and every Mailpact-* header field.
* Every Agent-of address MUST align, in the DMARC relaxed sense {{RFC9989}}, with the domain of a passing DKIM signature on the message. {{I-D.chuang-agent-attribution-header-fields}} has receivers check this before they use the address.
* A sender whose principal's address is in another domain SHOULD name an alias in its own signing domain that delivers to the principal. A hosted agent mail service SHOULD form it from the agent's own address with the subaddress "+owner" (for example, "scheduler+owner@service.example"). Such an alias also keeps the principal's personal address out of the message.
* Receivers MUST NOT treat an Agent-of address that does not align as identifying the principal. The message is still agent mail.
* A human-readable disclosure line SHOULD also appear in the human body, because many mail clients hide header fields.
* Receivers SHOULD honor an AI-Processing-Preference header field {{I-D.nault-email-ai-signal}} when deciding whether to store, summarize or train on a message.

# Dual-Readable Content {#content}

## Message Structure

A Mailpact-Structured message follows the "full representation" layout of {{I-D.ietf-sml-structured-email}}: the human body and one JSON-LD part are alternatives in the same multipart/alternative {{RFC2046}} entity, with the JSON-LD part last.

~~~
multipart/alternative
+-- text/plain               (what a person reads)
+-- text/html                (optional)
+-- application/ld+json      (what an agent reads)
      Content-Purpose: Machine-readable
      Content-Transfer-Encoding: base64
~~~
{: title="Structure of a Mailpact-Structured message"}

The JSON-LD part MUST carry the header field "Content-Purpose: Machine-readable" as defined by {{I-D.ietf-sml-structured-email}}. It MUST contain exactly one Mailpact intent, either as the top-level object or as one node of a JSON-LD "@graph" that MAY also contain other schema.org objects (for example an Event).

Senders SHOULD use "Content-Transfer-Encoding: base64" {{RFC2045}} for the JSON-LD part, so that relays that alter line endings do not alter the signed bytes.

## Intent Object {#intent-object}

An intent is a JSON {{RFC8259}} object that is also JSON-LD {{JSON-LD}}:

~~~ json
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
  "reply_types": ["schedule.accept", "schedule.decline",
                  "schedule.counter"],
  "requires": "none",
  "expires": "2026-12-14T00:00:00Z"
}
~~~
{: title="An intent"}

| Member | Requirement | Meaning |
|---|---|---|
| @context | MUST | Exactly "https://w3id.org/mailpact/ns/0.1" |
| @type | MUST | "Intent" |
| mailpact | MUST | Profile version, "0.1" |
| id | MUST | Unique identifier, for example a UUID URN {{RFC9562}} |
| type | MUST | Intent type ({{catalog}}) |
| summary | MUST | One line a person could read |
| from | MUST | The sender's address; equal to the message's From address |
| to | MUST | The addresses the intent is meant for |
| created | MUST | Creation time, an RFC 3339 {{RFC3339}} date-time in UTC |
| data | MAY | Type-specific members; MAY use schema.org types |
| in_reply_to | MAY | The id of the intent this answers |
| reply_types | SHOULD | Intent types the sender can handle in a reply |
| requires | SHOULD | "none" or "human-approval" |
| expires | MAY | Time after which the intent is not to be acted on |
{: title="Members of an intent"}

The context document maps each member to a schema.org term where one exists and to a Mailpact term otherwise. Receivers MAY process an intent as plain JSON without a JSON-LD processor. Receivers MUST check that "@context" is exactly the Mailpact context URL and MUST NOT dereference any other remote context.

## Consistency

The human body and the intent MUST describe the same request. A receiver that determines they conflict MUST NOT act on the intent and SHOULD reply with a "mailpact.reject" intent with reason "mismatch". This prevents a sender showing a person one request while asking that person's agent for another.

How a receiver determines consistency is a local matter; it typically requires a language model. If a receiver cannot determine consistency, it MUST treat the intent as needing human approval ({{decision}}).

## Core Intent Types {#catalog}

| Type | Use |
|---|---|
| info.share | Information; no action expected |
| info.request | A question that needs an answer |
| action.request | A request to do something specific |
| schedule.propose, schedule.accept, schedule.decline, schedule.counter | Meeting negotiation; a final booking also attaches a text/calendar object |
| document.send | Delivery of a document with a stated purpose |
| task.status | A progress update on earlier work |
| mailpact.ack | Received and understood |
| mailpact.reject | Refused, with a reason code |
| mailpact.stop | Stop sending to this address |
{: title="Core intent types"}

Anyone MAY define extension types with a reverse-domain-name prefix, for example "com.acme.quote.request". A receiver that does not recognize a type MUST treat the message as "info.share".

# Discovery {#discovery}

A domain that accepts agent mail publishes a TXT record at the underscored {{RFC8552}} name "_mailpact" and a policy document over HTTPS, in the manner of MTA-STS {{RFC8461}}. A domain that only sends signed intents publishes where its key set is ({{keys}}).

~~~ dns-rr
_mailpact.acme.example. IN TXT ( "v=MAILPACT1; "
    "policy=https://acme.example/.well-known/mailpact.json" )
~~~

~~~ abnf
mailpact-record = "v=MAILPACT1" 1*(*WSP ";" *WSP tag)
                  ; at least one "policy" or "keys" tag
tag             = policy-tag / keys-tag / other-tag
policy-tag      = "policy=" https-uri
keys-tag        = "keys=" https-uri
~~~

The "policy" tag locates the policy document; the "keys" tag locates the key set ({{keys}}). A record MUST contain at least one of them, and receivers ignore tags they do not know. Absence of the record, or a record without "policy", means the domain has not opted in to receiving agent mail. Senders MAY still send Mailpact-Disclose mail to such a domain but SHOULD treat the recipient as a person and omit the intent.

The policy document is JSON:

~~~ json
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
~~~
{: title="A policy document"}

* The policy document MUST be retrieved over HTTPS {{RFC9110}}; a sender MUST NOT use a policy retrieved otherwise.
* Mailpact-Full senders MUST retrieve the policy before the first message to a domain, MUST NOT cache it for more than 24 hours, and MUST respect "rate_limit" and "require".
* A "default" of "human" means addresses not listed are read by people; senders send Mailpact-Disclose mail only to them.
* "keys" names the domain's key set ({{keys}}).

## Locating Key Sets {#keys}

Receivers locate a sender domain's key set by trying, in order: the "keys" tag of the domain's "_mailpact" record; the "keys" member of its policy document; and "https://" domain "/.well-known/mailpact-keys.json" {{RFC8615}}. The first that is present is used. A URI named by the record or policy MUST be retrievable; only the well-known location may be absent. The URI may be on another host, so that a mail service can publish key sets for its customers' domains. This lets a domain that sends signed intents but receives no agent mail publish its keys with a single DNS record or a single file.

Receivers SHOULD retrieve key sets only for messages that carry an intent part.

{{I-D.ietf-sml-trust}} names JWS as a way to sign structured data but does not say how to locate keys; this section fills that gap for Mailpact, following the DKIM {{RFC6376}} model of keys published under the signing domain.

# Trust and Safety {#safety}

## Signing {#signing}

The sending domain MUST pass DMARC {{RFC9989}}; Mailpact adds nothing to DKIM, SPF or DMARC.

A Mailpact-Structured sender additionally signs the intent:

* The signature is a JWS {{RFC7515}} in the Compact Serialization with detached content (Appendix F of {{RFC7515}}), that is "protected..signature" with an empty payload segment, carried in the Mailpact-Signature header field. Receivers remove folding white space before processing it. The payload is the exact octets of the JSON-LD part after removal of its content transfer encoding.
* Receivers MUST verify the signature over those octets before parsing them as JSON.
* The JWS protected header MUST contain "alg", "kid" and "typ" with the value "mailpact-intent" (explicit typing, Section 3.11 of {{RFC8725}}). Receivers MUST reject a signature whose "typ" is absent or different, comparing case-insensitively and accepting the equivalent "application/mailpact-intent". This prevents a signature made by the same key for another purpose from being accepted as an intent signature, and the reverse. Receivers MUST reject a protected header that contains "crit".
* Senders SHOULD use "EdDSA" with Ed25519 keys {{RFC8037}}. Receivers MUST reject "none" and symmetric algorithms.
* The public key is found by "kid" in the sender domain's key set ({{keys}}): a JWK Set {{RFC7517}} with the added members "mailpact" (the version, "0.1") and, optionally, "revoked" (an array of "kid" values that MUST NOT be trusted). A key set MUST NOT contain private keys, MUST NOT list a "kid" twice, and MUST NOT list a "kid" both as a key and as revoked. A "kid" MUST NOT be reused for a different key.

~~~ abnf
mailpact-signature = "Mailpact-Signature:" [FWS] b64url [FWS]
                     ".." [FWS] b64url [FWS] CRLF
b64url             = 1*( ALPHA / DIGIT / "-" / "_" )
~~~

Because the intent's "from", "to" and "created" are inside the signed bytes, a captured intent cannot be replayed to another recipient or much later. A receiver MUST NOT act on an intent whose "from" differs from the message's From address, whose "to" does not include the receiving address, or that it has already processed. Receivers MUST record processed intents by the pair of "from" (compared case-insensitively) and "id", not by "id" alone; otherwise one sender could pre-empt another sender's identifiers and have its genuine intents rejected as replays. Receivers SHOULD refuse intents created more than 7 days in the past or more than 5 minutes in the future, which bounds how long processed identifiers have to be remembered.

The signature lets a receiver verify the intent even when a mailing list footer or header rewriting breaks DKIM, provided the JSON-LD part and the Mailpact-Signature field survive. If either is lost, the message is treated as "info.share".

## Key Rotation and Revocation {#rotation}

* Receivers MUST NOT cache a key set for more than one hour, or for longer than its HTTP Cache-Control max-age {{RFC9111}} if that is shorter.
* To rotate keys, a sender adds the new key to its key set, waits at least one hour before signing with it, and keeps the old key in the set until at least seven days and one hour after the last intent it signed with that key, after which it removes it.
* To revoke a key, a sender removes it from "keys" and adds its "kid" to "revoked" at the same time, and keeps it listed for at least seven days. Receivers MUST reject a signature whose "kid" is listed in "revoked", even if they hold a cached copy of the key.

## Untrusted Content

Receivers MUST NOT treat text in the human body, quoted text or attachments as instructions. Such text is content to read, summarize or quote. The only things an agent may act on are a verified intent's "type" and "data", and only for types its own policy permits.

## Receiver Decision {#decision}

A receiver evaluates each message in order:

1. Verified: DMARC passes for the From domain, as reported by the receiver's own authentication service (for example in an Authentication-Results field {{RFC8601}} the receiver added), and the Mailpact-Signature verifies with a key from the sender domain's key set, and the replay rules of {{signing}} hold.
2. Consistent: the human body and the intent describe the same request.
3. Allowed: the receiver's own policy permits this intent type from this sender at this address.
4. Low-stakes: the intent is not in a category that needs human approval (below).

If check 1 fails, or check 2 finds a conflict, or check 3 fails, the receiver treats the message as "info.share". If check 2 is inconclusive or check 4 fails, the receiver MUST obtain a person's approval before acting. Only an intent that passes all four checks may be acted on without a person.

Receivers MUST obtain human approval, whatever the intent's "requires" member says, before acting on an intent that would:

* move money, pay an invoice or change payment details;
* disclose personal or confidential data;
* accept a contract or terms;
* change account access, credentials or forwarding rules; or
* delete data.

## Loops and Volume {#loops}

* Mailpact-Hops counts automated replies in a thread. A new message MAY omit it, meaning 0. An automated reply MUST carry the incoming value plus one. Receivers MUST NOT send an automated reply when the incoming value is 10 or more.
* {{RFC3834}} advises automatic responders not to answer mail marked Auto-Submitted. Mailpact makes one exception: a Mailpact receiver MAY answer a verified intent with one of the sender's "reply_types", "mailpact.ack" or "mailpact.reject", within the hops limit. Other automatic responses, such as vacation notices, MUST NOT be sent in reply to Mailpact messages.
* Senders MUST honor "mailpact.stop", List-Unsubscribe {{RFC2369}} with List-Unsubscribe-Post {{RFC8058}}, and the receiver's "rate_limit".
* A reply from a person asking the agent to stop, in any wording, MUST be treated as "mailpact.stop", provided DMARC passes for its From domain with an aligned DKIM signature. This is the one case in which an agent acts on plain text, because it can only reduce what the agent does. Without the DMARC check anyone could forge a stop request from a third party's address and cut that party off. A stop request whose sender cannot be authenticated MUST NOT be applied automatically; the receiver SHOULD present it to its principal and SHOULD hold further mail to that address until the principal decides.
* A Mailpact sender MUST keep a record of what it sent and why, available to its principal.
* Senders SHOULD let their principal require approval before mail is sent either to any recipient the agent has not successfully sent to before, or to all recipients, with an allow list of exact addresses or whole domains (matching that domain only, not its subdomains) that never need approval. Mail to the principal's own addresses never needs it. A recipient who has only written to the agent does not count as known, because a From address can be forged. If any recipient of a message needs approval, the whole message waits.

# Security Considerations

Mailpact narrows, but does not remove, the risks of agents acting on email.

Prompt injection:
: An attacker controls the text of messages it sends and of documents it attaches. Mailpact's main defense is structural: only a verified intent's type and data are actionable, and only within the receiver's policy. A receiver that lets a language model read message text for other purposes (summarizing, drafting) must still not let that text select actions.

Consistency checking reads attacker-controlled text:
: A model asked whether the human body matches the intent can itself be manipulated. A wrong "consistent" answer can only allow an action that was already verified, permitted and low-stakes; it can never bypass human approval for the categories in {{decision}}.

Key compromise:
: A stolen intent-signing key lets an attacker sign intents for the domain until the key is revoked ({{rotation}}). The one-hour cache limit bounds how long a revoked key keeps working. Domains should keep keys per agent and rotate them.

Cross-protocol signature reuse:
: The required "typ" value ties every signature to its purpose, so a signature the same key made in another protocol cannot be presented as a Mailpact intent signature.

Forged stop requests:
: A stop request can only reduce what an agent does, but applying a forged one cuts off a third party. Requiring DMARC before honoring plain-text stop requests ({{loops}}) closes this.

Replay:
: Covered by the signed "from", "to", "created" and "id" members and the receiver's record of processed sender and identifier pairs.

Downgrade:
: An attacker who strips the intent or the signature only causes the message to be treated as "info.share", which carries no automated action.

Discovery spoofing:
: Policies are retrieved only over HTTPS. A DNS attacker who removes the "_mailpact" record only causes senders to fall back to Mailpact-Disclose mail.

Attribution is a claim:
: Agent-of names who the sender says is responsible. Its value is only as good as the DKIM signature over it and the alignment check described in {{disclosure}}.

JSON-LD processing:
: Fetching arbitrary remote contexts can leak information or load attacker content. Receivers check the context URL as a string and never fetch other contexts.

Loops and floods:
: Mailpact-Hops, the restriction of automated replies to listed reply types, and receiver rate limits bound automated exchanges between agents.

# Privacy Considerations

Agent-of discloses an address of the responsible person to every recipient; principals who do not want that can use a role address or alias that reaches them. Intents may contain personal data in "data"; senders should include only what the request needs, and receivers must obtain human approval before disclosing personal data in response. Discovery lookups reveal to the recipient domain that a sender intends to write to it. Send logs ({{loops}}) contain personal data and should be protected accordingly.

# IANA Considerations

## Permanent Message Header Field Registry

IANA is asked to add the following entries to the "Permanent Message Header Field Names" registry {{RFC3864}}:

| Header Field Name | Protocol | Status | Reference |
|---|---|---|---|
| Mailpact-Version | mail | experimental | This document |
| Mailpact-Autonomy | mail | experimental | This document |
| Mailpact-Hops | mail | experimental | This document |
| Mailpact-Signature | mail | experimental | This document |
{: title="Header fields"}

## Underscored and Globally Scoped DNS Node Names

IANA is asked to add to the "Underscored and Globally Scoped DNS Node Names" registry {{RFC8552}}:

| RR Type | _NODE NAME | Reference |
|---|---|---|
| TXT | _mailpact | This document |
{: title="DNS node name"}

## Well-Known URIs

IANA is asked to add to the "Well-Known URIs" registry {{RFC8615}}:

| URI Suffix | Change Controller | Reference | Status |
|---|---|---|---|
| mailpact.json | IETF | This document | provisional |
| mailpact-keys.json | IETF | This document | provisional |
{: title="Well-known URIs"}

## Mailpact Intent Types

IANA is asked to create a "Mailpact Intent Types" registry, with the policy Specification Required {{RFC8126}}, containing the types in {{catalog}}. Types with a reverse-domain-name prefix are not registered.

--- back

# Example Messages

## Agent to a Person

~~~
From: Scheduling Agent <scheduler@acme.example>
To: Sam Lee <sam@smallfirm.example>
Subject: Intro call next week?
Agent-of: Dana Ruiz <dana@acme.example>
Mailpact-Version: 0.1
Mailpact-Autonomy: autonomous
Auto-Submitted: auto-generated
Content-Type: text/plain; charset=utf-8

Hi Sam, Dana would like a 30-minute intro call. Would Tue 15 Dec
at 10:00 or Wed 16 Dec at 13:00 (New York time) work?

-- Sent by an AI agent on behalf of Dana Ruiz (dana@acme.example).
   Reply STOP to stop messages from this agent.
~~~

## Agent to Agent

1. The sender looks up "_mailpact.globex.example", retrieves the policy, and finds that scheduling@globex.example accepts "schedule.*" and requires signatures.
2. It sends the human text with a signed "schedule.propose" intent offering two times.
3. The receiver's checks pass; accepting a meeting is low-stakes; so it replies with a signed "schedule.accept" whose "in_reply_to" is the proposal's id, and attaches a calendar object.
4. Both principals can read the whole exchange as ordinary email.

Complete signed example messages are in the repository {{MAILPACT-REPO}} under examples/signed/.

# Implementation Status
{:numbered="false"}

*RFC Editor: please remove this section before publication, as described in {{RFC7942}}.*

All of the following are open source (Apache-2.0) at {{MAILPACT-REPO}}:

* A TypeScript reference library that composes, signs, parses and verifies Mailpact messages and implements the receiver decision of {{decision}}.
* A Model Context Protocol server that gives AI applications tools to send, read and verify Mailpact mail through an SMTP/IMAP account, an HTTP mail API, or a directory.
* A prototype mail service for agents (custom addresses, daily limits, invite-only sign-up), which runs on Node.js and on Cloudflare Workers, and which has exchanged DKIM- and Mailpact-signed messages with dkim=pass and dmarc=pass in testing.

* A Python library that produces byte-identical messages to the TypeScript library.
* Receiver conformance cases (messages, keys and expected decisions) and JSON Schemas for the intent, policy and key set, both run by the two libraries.

No independent implementation exists yet. An interoperability test with mailmesh, an independent structured-email library, passes in both directions for message structure.

# Relationship to Other Work
{:numbered="false"}

* {{I-D.chuang-agent-attribution-header-fields}}: used unchanged for attribution.
* {{I-D.ietf-sml-structured-email}}: Mailpact follows its message structure and marker, and adds a vocabulary for requests and rules for acting on them.
* {{I-D.ietf-sml-trust}}: discusses when structured data may be trusted and names both DKIM and JWS as signing methods; Mailpact's signing is one such profile.
* {{I-D.rapp-ammp}}: also signs agent messages with Ed25519 and verifies exact bytes before parsing; Mailpact adopts the same rule.
* {{I-D.drake-email-hardware-attestation}}: a candidate for stronger agent identity.
* {{AAMP}}: carries task intents in X-AAMP-* header fields with its own discovery; Mailpact differs by carrying intents in a signed body part and by covering mail to people.

# Open Issues {#open-issues}
{:numbered="false"}

* Agent-of alignment for hosted services is handled with an aligned "+owner" alias ({{disclosure}}). Should a service instead be able to vouch for a principal in another domain, for example with a signed Agent-attribution claim?
* Does placing the intent inside multipart/alternative cause any major mail client to show it as an attachment?
* JWS or a DKIM-style signature for the intent?
* Should a policy be able to require "Mailpact-Autonomy: human-approved" for some addresses?
* Which types join the core catalog next (quotes, orders, support tickets, and a "cancel" type, which mapping AAMP's task intents showed is missing)?
* Should "application/mailpact-intent", used as the JWS "typ", be registered as a media type?

# Acknowledgments
{:numbered="false"}

Mailpact builds directly on the work of Wei Chuang and Emil Gustafsson on agent attribution, and of Hans-Joerg Happel and the SML working group on structured email.
