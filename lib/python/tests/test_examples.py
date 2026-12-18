from __future__ import annotations

from helpers import example, example_json, public_keys

from mailpact import parse_message, read_intent, validate_intent


def test_a_agent_to_human_is_disclose_with_no_intent():
    m = parse_message(example("a-agent-to-human.eml"))
    assert m.conformance == "disclose"
    assert m.intent_part is None
    assert m.disclosure.is_agent
    assert m.disclosure.list_unsubscribe_post == "List-Unsubscribe=One-Click"


def test_b_intent_part_holds_exactly_the_json_file():
    m = parse_message(example("b-agent-to-agent-propose.eml"))
    assert m.intent_part is not None and m.intent_part.in_alternative
    import json

    assert json.loads(m.intent_part.data) == example_json("intent-schedule-propose.json")


def test_c_reply_has_hops_1():
    m = parse_message(example("c-agent-to-agent-accept.eml"))
    assert m.disclosure.hops == 1
    assert m.disclosure.auto_submitted == "auto-replied"


def test_placeholder_signatures_fall_back_to_info_share():
    m = parse_message(example("b-agent-to-agent-propose.eml"))
    r = read_intent(m, keys=public_keys("acme.example"), receiving_address="scheduling@globex.example")
    assert r.status == "bad-signature"
    assert r.effective_type == "info.share"
    assert r.intent is None


def test_intent_json_files_validate():
    for name in ("intent-schedule-propose.json", "intent-schedule-accept.json"):
        assert validate_intent(example_json(name)).ok


def test_signed_b_verifies_with_published_keys():
    import json

    keys = json.loads(example("signed/acme.example.mailpact-keys.json"))
    m = parse_message(example("signed/b-agent-to-agent-propose.eml"))
    r = read_intent(m, keys=keys, receiving_address="scheduling@globex.example")
    assert r.status == "verified", r.reasons
    assert r.effective_type == "schedule.propose"


def test_signed_c_verifies_and_carries_an_invite():
    import json

    keys = json.loads(example("signed/globex.example.mailpact-keys.json"))
    m = parse_message(example("signed/c-agent-to-agent-accept.eml"))
    r = read_intent(m, keys=keys, receiving_address="scheduler@acme.example")
    assert r.status == "verified", r.reasons
    assert any(a.content_type == "text/calendar" for a in m.attachments)


def test_signed_b_fails_with_the_wrong_domains_keys():
    import json

    keys = json.loads(example("signed/globex.example.mailpact-keys.json"))
    m = parse_message(example("signed/b-agent-to-agent-propose.eml"))
    assert read_intent(m, keys=keys, receiving_address="scheduling@globex.example").status == "bad-signature"


def test_survives_a_relay_that_rewrites_crlf_to_lf():
    import json

    keys = json.loads(example("signed/acme.example.mailpact-keys.json"))
    raw = example("signed/b-agent-to-agent-propose.eml").replace(b"\r\n", b"\n")
    r = read_intent(parse_message(raw), keys=keys, receiving_address="scheduling@globex.example")
    assert r.status == "verified"
