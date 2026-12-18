"""The Python and TypeScript libraries must agree byte for byte."""

from __future__ import annotations

import json
from datetime import datetime

from helpers import FIXTURES

from mailpact import (
    Address,
    Attachment,
    ListUnsubscribe,
    SigningKey,
    compose_message,
    parse_message,
    read_intent,
)

GOLDEN = json.loads((FIXTURES / "golden.json").read_text())


def addr(a):
    return a if isinstance(a, str) else Address(a["address"], a.get("name"))


def compose_case(name: str, key: SigningKey | None = None):
    c = GOLDEN["cases"][name]
    lu = c.get("listUnsubscribe")
    return compose_message(
        from_=addr(c["from"]),
        to=[addr(a) for a in c["to"]],
        cc=[addr(a) for a in c.get("cc", [])],
        subject=c["subject"],
        agent_of=[addr(a) for a in c["agentOf"]],
        agent_attribution=c.get("agentAttribution"),
        autonomy=c["autonomy"],
        text=c["text"],
        html=c.get("html"),
        list_unsubscribe=ListUnsubscribe(lu.get("mailto"), lu.get("https"), lu.get("oneClick", False)) if lu else None,
        ai_processing_preference=c.get("aiProcessingPreference"),
        attachments=[Attachment(a["contentType"], a["content"], a["filename"]) for a in c.get("attachments", [])],
        date=datetime.fromisoformat(c["date"].replace("Z", "+00:00")),
        message_id=c["messageId"],
        in_reply_to=c.get("inReplyTo"),
        references=c.get("references", []),
        extra_headers=[tuple(h) for h in c.get("extraHeaders", [])],
        intent=c.get("intent"),
        signing_key=key,
        hops=c.get("hops"),
    )


def test_plain_message_matches_typescript_byte_for_byte():
    m = compose_case("plain")
    assert m.raw == (FIXTURES / "golden-plain.eml").read_bytes().decode("utf-8")
    assert m.dkim_headers == GOLDEN["results"]["plain"]["dkimHeaders"]


def test_signed_message_matches_typescript_byte_for_byte():
    jwk = GOLDEN["edPrivateJwk"]
    m = compose_case("structured", SigningKey(jwk, jwk["kid"], "EdDSA"))
    assert m.raw == (FIXTURES / "golden-structured.eml").read_bytes().decode("utf-8")
    assert m.dkim_headers == GOLDEN["results"]["structured"]["dkimHeaders"]


def test_typescript_messages_verify_here_eddsa_and_es256():
    for name in ("golden-structured.eml", "golden-es256.eml"):
        parsed = parse_message((FIXTURES / name).read_bytes())
        reading = read_intent(parsed, keys=GOLDEN["keys"], receiving_address="calendar@globex.example")
        assert reading.status == "verified", (name, reading.reasons)
        assert reading.intent == GOLDEN["cases"]["structured"]["intent"]
        assert parsed.disclosure.hops == 2


def test_plain_message_parses_like_typescript():
    p = parse_message((FIXTURES / "golden-plain.eml").read_bytes())
    c = GOLDEN["cases"]["plain"]
    assert p.subject == c["subject"]
    assert p.cc == [Address("zoe@globex.example", "Zoë Ångström")]
    assert [a.filename for a in p.attachments] == [a["filename"] for a in c["attachments"]]
    assert p.attachments[1].data == b"%PDF-1.4 fake"
    assert p.disclosure.agent_attribution == c["agentAttribution"]
    assert p.disclosure.list_unsubscribe == "<mailto:stop@acme.example>, <https://acme.example/stop>"
    assert p.text is not None and "Ça va?" in p.text and "Reply STOP" in p.text
    assert p.conformance == "disclose"
