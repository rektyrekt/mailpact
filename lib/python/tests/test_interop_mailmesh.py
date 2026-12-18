"""Interop with mailmesh (https://pypi.org/project/mailmesh/, Apache-2.0), another Python
library that sends IETF structured email (draft-ietf-sml-structured-email). Skipped unless
mailmesh is installed; CI installs a pinned version in the "interop" job.

What this proves, both ways:
- mailmesh finds the intent in a real signed Mailpact message (same MIME layout and marker).
- Mailpact reads mailmesh's messages without errors, and never acts on them: they carry no
  Mailpact signature, so they are information only.
"""

from __future__ import annotations

import email
import json

import pytest
from helpers import example, public_keys

from mailpact import (
    MemoryReplayStore,
    ReceiverPolicy,
    create_intent,
    evaluate_incoming,
    inspect_unverified_intent,
    parse_message,
    read_intent,
    serialize_intent,
)

mailmesh_se = pytest.importorskip("mailmesh.structured_email")
mailmesh_adapter = pytest.importorskip("mailmesh.smtp_imap.adapter")
StructuredEmail = mailmesh_se.StructuredEmail


def test_mailmesh_reads_a_signed_mailpact_message():
    raw = example("signed/b-agent-to-agent-propose.eml")
    sd = StructuredEmail.parse_structured_data(email.message_from_bytes(raw))
    assert sd is not None
    assert (sd["@type"], sd["type"], sd["@context"]) == ("Intent", "schedule.propose", "https://w3id.org/mailpact/ns/0.1")
    # mailmesh's IMAP read path sees the human text and the structured data too.
    bm = mailmesh_adapter._parse_email_to_backend_message(raw, "1")
    assert bm.has_structured_data and bm.structured_data["type"] == "schedule.propose"
    assert "30-minute intro call" in (bm.text_body or "")


def mailmesh_message(data: dict, context: str = "https://schema.org/") -> bytes:
    se = StructuredEmail()
    se.add_human_text("Team lunch on Friday at noon.")
    se.set_structured_data(data, schema_context=context)
    m = se.to_mime()
    m["From"] = "bot@mesh.example"
    m["To"] = "scheduling@globex.example"
    m["Subject"] = "Lunch"
    return m.as_bytes()


def test_mailpact_reads_a_mailmesh_message_as_information():
    msg = parse_message(mailmesh_message({"@type": "Event", "name": "Team lunch", "startDate": "2030-01-18T12:00:00Z"}))
    assert msg.intent_part is not None and msg.text.startswith("Team lunch")
    r = read_intent(msg, keys=public_keys("acme.example"), receiving_address="scheduling@globex.example")
    assert (r.status, r.effective_type) == ("unsigned", "info.share")


def test_an_unsigned_mailpact_intent_sent_by_mailmesh_is_never_acted_on():
    intent = create_intent(
        type="schedule.propose", summary="Lunch", from_="bot@mesh.example", to=["scheduling@globex.example"], data={"slots": ["2030-01-18T12:00:00Z"]}
    )
    body = {k: v for k, v in json.loads(serialize_intent(intent)).items() if k != "@context"}
    msg = parse_message(mailmesh_message(body, context="https://w3id.org/mailpact/ns/0.1"))
    assert inspect_unverified_intent(msg)["type"] == "schedule.propose"
    d = evaluate_incoming(
        msg,
        receiving_address="scheduling@globex.example",
        auth="mx.globex.example",
        policy=ReceiverPolicy(allow=["schedule.*"]),
        replay_store=MemoryReplayStore(),
        keys=public_keys("acme.example"),
        consistency=lambda t, i: True,
    )
    assert (d.action, d.effective_type) == ("treat-as-info", "info.share")
