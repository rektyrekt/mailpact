# Mailpact as an IETF Internet-Draft (not submitted)

[`draft-rekt-mailpact.md`](draft-rekt-mailpact.md) is the Mailpact spec rewritten in the format the IETF uses for proposals. **It has not been submitted anywhere.** Submitting is a public step, and it's Rekt's decision.

## What an Internet-Draft is

An Internet-Draft ("I-D") is how anyone proposes an idea to the IETF, the group that maintains email standards. Anyone can submit one, for free. It isn't a standard, and nobody has to approve it first. It is public and stays in the IETF archive for good. Each version expires after six months unless a new one replaces it.

Compared with [`spec/mailpact-v0.1.md`](../spec/mailpact-v0.1.md), this version:

- uses IETF wording: requirement words like MUST, formal syntax (ABNF) for the new header fields and DNS record, and references to the exact standards it builds on;
- adds the sections the IETF expects: Security, Privacy, and IANA (asking for the four header names, the `_mailpact` DNS name and the two `/.well-known/` files to be registered);
- adds an "Implementation Status" section listing our running code, which helps reviewers;
- updates references: DMARC is now RFC 9989 (May 2026), and the Agent-of draft is at revision -01 (November 2026).

## Build it

```sh
gem install kramdown-rfc   # converts the Markdown to the IETF's XML format
pip install xml2rfc        # the IETF's official formatter
make                       # writes build/draft-rekt-mailpact-00.txt and .html
```

CI builds it on every change (the "Internet-Draft" workflow), and the text and HTML can be downloaded from the run.

## Before submitting: Rekt's decisions

1. **Author name and email.** The IETF lists a real name and a contact address. The file says "Rekt" and has a TODO for the email. The draft's file name usually starts with the first author's surname (`draft-<surname>-mailpact`), so it may change too.
2. **Make the `mailpact` repository public.** The draft links to it for code and examples.
3. **Where to send it.** Recommended: as an individual draft, then announce it on the SML working group's mailing list, where agent email is already being discussed. It is marked "Experimental", which fits a first proposal.
4. **Patents.** IETF rules (BCP 78 and 79) apply on submission. The project's [patent pledge](../PATENT-PLEDGE.md) can also be filed as an IETF IPR disclosure. A lawyer should look at the pledge first.
5. **Agent-of alignment (settled 18 Dec 2026):** the Agent-of draft (revision -01) requires the Agent-of address to "align" with the domain that DKIM-signs the message. Mailpact now says hosted services name an alias on their own domain, `agent+owner@service`, which delivers to the person. CarrierBots does this. The draft keeps one smaller open question: whether a service could vouch for a person on another domain instead.

Submitting is done at <https://datatracker.ietf.org/submit/> by uploading the XML from `build/`.
