from __future__ import annotations

import re

import pytest
from helpers import public_keys, signing_key

from mailpact import (
    MAILPACT_CONTEXT,
    Address,
    Attachment,
    AuthResults,
    DkimResult,
    agent_of_alignment,
    build_keys_file,
    check_dkim_coverage,
    compose_message,
    compose_reply,
    create_intent,
    decode_agent_attribution,
    dkim_headers_to_sign,
    effective_type,
    extract_intent,
    format_address,
    generate_signing_key,
    parse_address_list,
    parse_message,
    read_authentication_results,
    read_intent,
    sender_authenticated,
    type_matches,
    verify_intent_signature,
)


def propose():
    return create_intent(
        type="schedule.propose",
        summary="30-minute intro call next week",
        from_="scheduler@acme.example",
        to=["scheduling@globex.example"],
        data={"duration_minutes": 30, "slots": ["2026-12-15T15:00:00Z"]},
        reply_types=["schedule.accept", "schedule.decline"],
    )


BASE = dict(
    from_=Address("scheduler@acme.example", "Scheduling Agent"),
    to=["scheduling@globex.example"],
    subject="Intro call",
    agent_of=[Address("dana@acme.example", "Dana Ruiz")],
    autonomy="autonomous",
    text="Dana would like a 30-minute intro call on Tue 15 Dec at 15:00 UTC.",
)


def compose(**over):
    return compose_message(**{**BASE, **over})


def test_round_trips_a_signed_structured_message():
    intent = propose()
    sent = compose(intent=intent, signing_key=signing_key("acme.example"))
    assert "\r\n" in sent.raw
    assert all(len(line) <= 78 for line in sent.raw.split("\r\n"))
    m = parse_message(sent.raw)
    assert m.conformance == "structured"
    assert m.problems == []
    assert m.disclosure.auto_submitted == "auto-generated"
    assert "Sent by an AI agent on behalf of Dana Ruiz (dana@acme.example)" in (m.text or "")
    r = read_intent(m, keys=public_keys("acme.example"), receiving_address="scheduling@globex.example")
    assert r.status == "verified"
    assert r.intent == intent
    assert r.effective_type == "schedule.propose"


def test_lists_every_disclosure_header_for_dkim():
    sent = compose(agent_attribution={"owner": "dana@acme.example"}, intent=propose(), signing_key=signing_key("acme.example"))
    for h in ("From", "Agent-of", "Agent-attribution", "Mailpact-Version", "Mailpact-Autonomy", "Mailpact-Signature"):
        assert h in sent.dkim_headers
    m = parse_message(sent.raw)
    assert decode_agent_attribution(next(h.value for h in m.headers if h.name == "Agent-attribution")) == {"owner": "dana@acme.example"}
    assert m.disclosure.agent_attribution == {"owner": "dana@acme.example"}
    assert dkim_headers_to_sign(m.headers) == sent.dkim_headers


def test_encodes_non_ascii_subjects_names_and_bodies():
    subject = "Café meeting ☕ about the très long subject line that needs several encoded words"
    sent = compose(
        from_=Address("scheduler@acme.example", "Agent Zoë"),
        agent_of=[Address("jose@acme.example", "José Müller, CEO")],
        subject=subject,
        text="Prix: 12 € — merci.\nA line with trailing space \nend",
        html="<p>Prix: 12 €</p>",
    )
    assert not re.search(r"[^\x00-\x7f]", sent.raw)
    m = parse_message(sent.raw)
    assert m.subject == subject
    assert m.from_ is not None and m.from_.name == "Agent Zoë"
    assert m.disclosure.agent_of[0] == Address("jose@acme.example", "José Müller, CEO")
    assert "Prix: 12 € — merci.\r\nA line with trailing space \r\nend" in (m.text or "")
    assert "12 €" in (m.html or "")


def test_refuses_intents_that_do_not_match_the_envelope():
    with pytest.raises(ValueError, match="intent.from"):
        compose(from_="other@acme.example", intent=propose(), signing_key=signing_key("acme.example"))
    with pytest.raises(ValueError, match="not a recipient"):
        compose(to=["someone@else.example"], intent=propose(), signing_key=signing_key("acme.example"))
    with pytest.raises(ValueError, match="must be signed"):
        compose(intent=propose())
    with pytest.raises(ValueError, match="agent_of"):
        compose(agent_of=[])


def test_refuses_header_injection_in_extra_headers():
    with pytest.raises(ValueError, match="one line"):
        compose(extra_headers=[("X-Note", "hi\r\nBcc: x@y.example")])


def test_detects_a_tampered_intent():
    sent = compose(intent=propose(), signing_key=signing_key("acme.example"))
    m = parse_message(sent.raw)
    assert m.intent_part is not None
    data = bytearray(m.intent_part.data)
    data[-3] ^= 1
    assert verify_intent_signature(m.disclosure.signature, bytes(data), public_keys("acme.example")).status == "invalid"


def test_downgrades_unsigned_and_replayed_intents():
    unsigned = compose(intent=propose(), allow_unsigned=True)
    u = read_intent(parse_message(unsigned.raw), keys=public_keys("acme.example"), receiving_address="scheduling@globex.example")
    assert u.status == "unsigned" and u.effective_type == "info.share"
    signed = compose(intent=propose(), signing_key=signing_key("acme.example"))
    r = read_intent(parse_message(signed.raw), keys=public_keys("acme.example"), receiving_address="ap@globex.example")
    assert r.status == "mismatch" and r.intent is None
    forged = signed.raw.replace("From: Scheduling Agent <scheduler@acme.example>", "From: Evil <evil@acme.example>")
    f = read_intent(parse_message(forged), keys=public_keys("acme.example"), receiving_address="scheduling@globex.example")
    assert f.status == "mismatch"


def test_compose_reply_increments_hops_and_threads():
    first = parse_message(compose(intent=propose(), signing_key=signing_key("acme.example"), message_id="<p1@acme.example>").raw)
    reply = compose_reply(first, from_="scheduling@globex.example", agent_of=["lee@globex.example"], autonomy="autonomous", text="Tue 15 Dec works.")
    m = parse_message(reply.raw)
    assert m.disclosure.hops == 1
    assert m.disclosure.auto_submitted == "auto-replied"
    assert m.subject == "Re: Intro call"
    assert m.in_reply_to == "<p1@acme.example>"
    assert m.references == ["<p1@acme.example>"]
    assert m.to[0].address == "scheduler@acme.example"
    tenth = parse_message(reply.raw.replace("Mailpact-Hops: 1", "Mailpact-Hops: 10"))
    with pytest.raises(ValueError, match="Hops"):
        compose_reply(tenth, from_="scheduler@acme.example", agent_of=["dana@acme.example"], autonomy="autonomous", text="x")


def test_works_with_a_freshly_generated_key():
    key = generate_signing_key("fresh-1")
    sent = compose(intent=propose(), signing_key=key.signing_key)
    r = read_intent(parse_message(sent.raw), keys=build_keys_file([key.public_jwk]), receiving_address="scheduling@globex.example")
    assert r.status == "verified"
    with pytest.raises(ValueError, match="private"):
        build_keys_file([{"kty": "OKP", "d": "secret"}])


def test_list_unsubscribe_accepts_an_address_or_a_mailto_uri():
    from mailpact import ListUnsubscribe

    for given in ("stop@acme.example", "mailto:stop@acme.example?subject=stop"):
        m = parse_message(compose(list_unsubscribe=ListUnsubscribe(mailto=given)).raw)
        assert (m.disclosure.list_unsubscribe or "").startswith("<mailto:stop@acme.example")


# intent rules


def test_requires_exact_context_and_valid_times():
    with pytest.raises(ValueError, match="created"):
        create_intent(type="info.share", summary="x", from_="a@b.example", to=["c@d.example"], created="yesterday")
    assert "@context" in (extract_intent({"@context": "https://evil.example/ctx", "@graph": []}).error or "")


def test_in_reply_to_null_is_written_only_when_asked():
    assert "in_reply_to" not in create_intent(type="info.share", summary="x", from_="a@b.example", to=["c@d.example"])
    assert create_intent(type="info.share", summary="x", from_="a@b.example", to=["c@d.example"], in_reply_to=None)["in_reply_to"] is None


def test_finds_the_one_intent_inside_a_graph():
    intent = propose()
    node = {k: v for k, v in intent.items() if k != "@context"}
    r = extract_intent({"@context": MAILPACT_CONTEXT, "@graph": [{"@type": "Event", "name": "Intro"}, node]})
    assert r.intent == {"@context": MAILPACT_CONTEXT, **node}
    assert r.others == [{"@type": "Event", "name": "Intro"}]


def test_unknown_types_and_patterns():
    assert effective_type("com.acme.quote.request") == "info.share"
    assert effective_type("com.acme.quote.request", ["com.acme.*"]) == "com.acme.quote.request"
    assert type_matches("schedule.*", "schedule.accept")
    assert not type_matches("schedule.*", "schedules.accept")


# DKIM and authentication results


def test_checks_that_dkim_covers_the_disclosure_headers():
    sent = compose(intent=propose(), signing_key=signing_key("acme.example"))
    good = parse_message(f"DKIM-Signature: v=1; d=acme.example; s=s; h={':'.join(sent.dkim_headers)}; b=x\r\n{sent.raw}")
    cov = check_dkim_coverage(good.headers, "scheduler@acme.example")
    assert cov.ok and cov.domain == "acme.example"
    bad = parse_message(f"DKIM-Signature: v=1; d=acme.example; s=s; h=From:To:Subject; b=x\r\n{sent.raw}")
    cov = check_dkim_coverage(bad.headers, "scheduler@acme.example")
    assert not cov.ok and "agent-of" in cov.missing
    unaligned = parse_message(f"DKIM-Signature: v=1; d=other.example; s=s; h={':'.join(sent.dkim_headers)}; b=x\r\n{sent.raw}")
    assert not check_dkim_coverage(unaligned.headers, "scheduler@acme.example").ok


def test_reads_only_our_own_servers_authentication_results():
    raw = (
        "Authentication-Results: evil.example; dkim=pass header.d=acme.example; dmarc=pass\r\n"
        "Authentication-Results: mx.globex.example; dkim=pass (good) header.d=acme.example header.s=s1; spf=pass smtp.mailfrom=acme.example; dmarc=pass header.from=acme.example\r\n"
        "From: a@acme.example\r\n\r\nhi"
    )
    ours = read_authentication_results(parse_message(raw).headers, "mx.globex.example")
    assert ours == AuthResults([DkimResult("pass", "acme.example")], spf="pass", dmarc="pass")
    assert sender_authenticated(ours, "a@acme.example")
    forged_only = "\r\n".join(line for line in raw.split("\r\n") if "mx.globex" not in line)
    assert not sender_authenticated(read_authentication_results(parse_message(forged_only).headers, "mx.globex.example"), "a@acme.example")


def test_header_i_only_results():
    raw = "\r\n".join(
        [
            "Authentication-Results: mx.globex.example;",
            " dkim=pass header.i=@acme.example header.s=mp1 header.a=rsa-sha256 header.b=TXuCNlsq;",
            " spf=softfail smtp.mailfrom=a@acme.example;",
            " dmarc=pass header.from=acme.example",
            "From: a@acme.example",
            "",
            "hello",
        ]
    )
    auth = read_authentication_results(parse_message(raw).headers, "mx.globex.example")
    assert auth.dkim == [DkimResult("pass", "acme.example", "TXuCNlsq")]
    assert sender_authenticated(auth, "a@acme.example")
    assert not sender_authenticated(auth, "a@evil.example")


def _cover(ar: str) -> bool:
    raw = "\r\n".join(
        [
            f"Authentication-Results: mx.globex.example; {ar}; dmarc=pass header.from=acme.example",
            "DKIM-Signature: v=1; d=acme.example; s=relay; h=From:To:Subject; b=RELAYsigAAAA; bh=x",
            "DKIM-Signature: v=1; d=acme.example; s=mp1; h=Agent-of:Mailpact-Version:From; b=OURSsigBBBB; bh=x",
            "From: a@acme.example",
            "Agent-of: owner@acme.example",
            "Mailpact-Version: 0.1",
            "",
            "hi",
        ]
    )
    m = parse_message(raw)
    return check_dkim_coverage(m.headers, "a@acme.example", read_authentication_results(m.headers, "mx.globex.example")).ok


def test_dkim_coverage_counts_only_signatures_that_passed():
    assert not _cover('dkim=pass header.i=@acme.example header.b="RELAYsig"; dkim=fail header.i=@acme.example header.b="OURSsigB"')
    assert _cover('dkim=fail header.i=@acme.example header.b="RELAYsig"; dkim=pass header.i=@acme.example header.b="OURSsigB"')
    assert not _cover("dkim=pass header.d=acme.example; dkim=fail header.d=acme.example")
    assert _cover("dkim=pass header.d=acme.example; dkim=pass header.d=acme.example")


def test_agent_of_alignment():
    auth = AuthResults([DkimResult("pass", "service.example"), DkimResult("fail", "gmail.example")])
    agents = [Address("bot+owner@service.example"), Address("dana@mail.service.example"), Address("dana@gmail.example")]
    assert agent_of_alignment(agents, auth) == (["bot+owner@service.example", "dana@mail.service.example"], ["dana@gmail.example"])


# addresses and attachments


def test_parses_common_address_list_forms():
    assert parse_address_list('"Lee, Sam" <sam@x.example>, dana@acme.example (Dana), Team: a@t.example, b@t.example;') == [
        Address("sam@x.example", "Lee, Sam"),
        Address("dana@acme.example"),
        Address("a@t.example"),
        Address("b@t.example"),
    ]
    assert format_address(Address("sam@x.example", "Lee, Sam")) == '"Lee, Sam" <sam@x.example>'


def test_attachment_names_round_trip():
    names = ["report.pdf", "Café menu.pdf", "Résumé de l'année " * 6 + ".txt"]
    m = compose_message(
        from_="agent@acme.example",
        to=["bob@globex.example"],
        subject="Files",
        agent_of=["alice@acme.example"],
        autonomy="autonomous",
        text="Files attached.",
        attachments=[Attachment("text/plain", "hello", n) for n in names],
    )
    assert all(len(line) <= 998 for line in m.raw.split("\r\n"))
    assert [a.filename for a in parse_message(m.raw).attachments] == names
    with pytest.raises(ValueError, match="one line"):
        compose(attachments=[Attachment("text/plain\r\nBcc: x@y.example", "x", "a.txt")])
