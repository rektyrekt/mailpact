"""Runs the shared conformance cases (spec/conformance/) and checks the repo's examples
against the JSON Schemas (spec/schemas/). The TypeScript library runs the same files."""

from __future__ import annotations

import json
from datetime import datetime

import pytest
from helpers import REPO

from mailpact import MemoryReplayStore, ReceiverPolicy, evaluate_incoming, extract_intent, parse_message

CONF = REPO / "spec" / "conformance"
INDEX = json.loads((CONF / "cases.json").read_text())
NOW = datetime.fromisoformat(INDEX["now"].replace("Z", "+00:00")).timestamp()


@pytest.mark.parametrize("case", INDEX["cases"], ids=[c["name"] for c in INDEX["cases"]])
def test_conformance_case(case):
    store = MemoryReplayStore(lambda: NOW)
    for step in case["steps"]:
        d = evaluate_incoming(
            parse_message((CONF / step["message"]).read_bytes()),
            receiving_address=INDEX["receiving_address"],
            keys=json.loads((CONF / step["keys"]).read_text()),
            auth=INDEX["trusted_authserv_id"],
            policy=ReceiverPolicy(allow=INDEX["policy"]["allow"]),
            replay_store=store,
            consistency=lambda text, intent: True,
            now=lambda: NOW,
        )
        e = step["expect"]
        assert (d.action, d.effective_type) == (e["action"], e["effective_type"]), (step["message"], d.reasons)
        if "signature" in e:
            sig = d.reading.signature if d.reading else None
            assert sig is not None and sig.status == e["signature"], step["message"]
        if "reason" in e:
            assert e["reason"] in " ".join(d.reasons), step["message"]


jsonschema = pytest.importorskip("jsonschema")


def schema(name: str):
    s = json.loads((REPO / "spec" / "schemas" / name).read_text())
    jsonschema.Draft202012Validator.check_schema(s)
    return jsonschema.Draft202012Validator(s)


def test_intents_match_the_schema():
    v = schema("intent.schema.json")
    intents = [json.loads((REPO / "examples" / n).read_text()) for n in ("intent-schedule-propose.json", "intent-schedule-accept.json")]
    for c in INDEX["cases"]:
        for s in c["steps"]:
            m = parse_message((CONF / s["message"]).read_bytes())
            if m.intent_part is not None:
                intents.append(extract_intent(json.loads(m.intent_part.data)).intent)
    assert len(intents) > 15
    for i in intents:
        v.validate(i)
    good = intents[0]
    for bad in [
        {**good, "@context": "https://evil.example/ctx"},
        {**good, "summary": "two\nlines"},
        {**good, "to": []},
        {**good, "requires": "maybe"},
        {**good, "type": "nodot"},
    ]:
        assert not v.is_valid(bad)


def test_keys_files_match_the_schema():
    v = schema("keys.schema.json")
    for f in (CONF / "keys").glob("*.json"):
        v.validate(json.loads(f.read_text()))
    assert not v.is_valid({"keys": [{"kty": "OKP", "crv": "Ed25519", "kid": "k", "x": "x", "d": "secret"}]})


def test_policy_schema():
    v = schema("policy.schema.json")
    v.validate({"mailpact": "0.1", "accepts_agent_mail": True, "keys": "https://acme.example/.well-known/mailpact-keys.json"})
    assert not v.is_valid({"mailpact": "0.1", "accepts_agent_mail": True, "keys": "http://plain.example/k.json"})
