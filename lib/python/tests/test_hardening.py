"""Signature type tag, key revocation, send-only key discovery and the new-recipient hold.
Mirrors lib/typescript/test/{signature,recipients}.test.ts and the matching discovery tests."""

from __future__ import annotations

import json

import pytest
from helpers import public_keys, signing_key

from mailpact import (
    INTENT_JWS_TYP,
    DiscoveryOptions,
    FetchResponse,
    PolicyCache,
    RecipientRules,
    b64url_decode,
    b64url_encode,
    build_keys_file,
    is_allowed_recipient,
    keys_from_discovery,
    keys_url_for,
    normalize_allow_entry,
    normalize_allow_list,
    parse_dns_record,
    recipients_needing_approval,
    sign_intent,
    validate_keys_file,
    verify_intent_signature,
)
from mailpact.signature import _private_from_jwk

DATA = b'{"@type":"Intent"}'


def sign_with_header(extra: dict) -> str:
    k = signing_key("acme.example")
    protected = b64url_encode(json.dumps({"alg": "EdDSA", "kid": k.kid, **extra}, separators=(",", ":")).encode())
    sig = _private_from_jwk(k.private_key).sign(f"{protected}.{b64url_encode(DATA)}".encode())  # type: ignore[arg-type,union-attr]
    return f"{protected}..{b64url_encode(sig)}"


def test_signs_with_typ_and_verifies():
    sig = sign_intent(DATA, signing_key("acme.example"))
    assert json.loads(b64url_decode(sig.split(".")[0]))["typ"] == INTENT_JWS_TYP
    assert verify_intent_signature(sig, DATA, public_keys("acme.example")).status == "valid"


@pytest.mark.parametrize("typ", ["application/mailpact-intent", "Mailpact-Intent"])
def test_accepts_long_form_and_any_case(typ):
    assert verify_intent_signature(sign_with_header({"typ": typ}), DATA, public_keys("acme.example")).status == "valid"


@pytest.mark.parametrize("extra", [{}, {"typ": "JWT"}, {"typ": "dpop+jwt"}])
def test_refuses_missing_or_other_typ(extra):
    r = verify_intent_signature(sign_with_header(extra), DATA, public_keys("acme.example"))
    assert r.status == "malformed"
    assert "typ" in (r.error or "")


def test_refuses_revoked_key():
    sig = sign_intent(DATA, signing_key("acme.example"))
    pub = public_keys("acme.example")["keys"][0]
    rotated = build_keys_file([{**pub, "kid": "acme-2027"}], [pub["kid"]])
    assert verify_intent_signature(sig, DATA, rotated).status == "revoked"


def test_keys_file_checks():
    k = public_keys("acme.example")["keys"][0]
    assert not validate_keys_file({"keys": [k, k]})[0]
    assert not validate_keys_file({"keys": [k], "revoked": [k["kid"]]})[0]
    assert not validate_keys_file({"keys": [k], "revoked": "x"})[0]
    assert validate_keys_file({"keys": [k], "revoked": ["old-1"]})[0]
    with pytest.raises(ValueError):
        build_keys_file([k], [k["kid"]])


# --- send-only domains and key caching ------------------------------------------

KEYS_URL = "https://keys.provider.example/acme.json"


def resolver(records):
    return lambda name: records.get(name, [])


def fetcher(files_fn):
    def fetch(url, timeout, max_bytes):
        body = files_fn().get(url)
        return FetchResponse(404, {}, b"") if body is None else FetchResponse(200, {}, json.dumps(body).encode())

    return fetch


def test_send_only_dns_record():
    assert parse_dns_record(f"v=MAILPACT1; keys={KEYS_URL}").keys == KEYS_URL  # type: ignore[union-attr]
    assert parse_dns_record("v=MAILPACT1; keys=http://a.example/k.json") is None
    assert parse_dns_record("v=MAILPACT1") is None
    opts = DiscoveryOptions(
        resolve_txt=resolver({"_mailpact.acme.example": [[f"v=MAILPACT1; keys={KEYS_URL}"]]}), fetch=fetcher(lambda: {KEYS_URL: public_keys("acme.example")})
    )
    cache = PolicyCache(opts)
    d = cache.get("acme.example")
    assert d.policy is None
    assert keys_url_for(d) == (KEYS_URL, "dns")
    assert keys_from_discovery(cache)("acme.example") == public_keys("acme.example")


def test_well_known_keys_fallback():
    wk = "https://acme.example/.well-known/mailpact-keys.json"
    found = PolicyCache(DiscoveryOptions(resolve_txt=resolver({}), fetch=fetcher(lambda: {wk: public_keys("acme.example")})))
    assert keys_from_discovery(found)("acme.example") == public_keys("acme.example")
    none = PolicyCache(DiscoveryOptions(resolve_txt=resolver({}), fetch=fetcher(lambda: {})))
    assert keys_from_discovery(none)("acme.example") is None


def test_keys_refetched_within_an_hour():
    t = [0.0]
    kid = public_keys("acme.example")["keys"][0]["kid"]
    served = [public_keys("acme.example")]
    wk = "https://acme.example/.well-known/mailpact-keys.json"
    cache = PolicyCache(DiscoveryOptions(resolve_txt=resolver({}), fetch=fetcher(lambda: {wk: served[0]})), now=lambda: t[0])
    lookup = keys_from_discovery(cache, now=lambda: t[0])
    assert len(lookup("acme.example")["keys"]) == 1  # type: ignore[index]
    served[0] = {"mailpact": "0.1", "keys": [], "revoked": [kid]}
    t[0] = 59 * 60
    assert len(lookup("acme.example")["keys"]) == 1  # type: ignore[index]
    t[0] = 61 * 60
    assert lookup("acme.example") == {"mailpact": "0.1", "keys": [], "revoked": [kid]}


# --- new-recipient hold ------------------------------------------------------------


def test_allow_entries():
    assert normalize_allow_entry(" Sam@SmallFirm.example ") == "sam@smallfirm.example"
    for e in ["@acme.example", "*@acme.example", "acme.example", "ACME.example"]:
        assert normalize_allow_entry(e) == "@acme.example", e
    for e in ["", "*", "*.acme.example", "acme", "a b@c.example", "sam@", "sam@-bad.example", "x@y@z.example", "..a@b.example"]:
        assert normalize_allow_entry(e) is None, e
    r = normalize_allow_list(["acme.example", "*@ACME.example", "nope", "sam@b.example"])
    assert (r.allow, r.invalid, r.too_many) == (["@acme.example", "sam@b.example"], ["nope"], False)
    assert normalize_allow_list([f"p{i}@a.example" for i in range(51)]).too_many


def test_allow_matching():
    allow = ["@acme.example", "sam@b.example"]
    assert is_allowed_recipient("Anyone@ACME.example", allow)
    assert is_allowed_recipient("sam@b.example", allow)
    assert not is_allowed_recipient("pat@b.example", allow)
    assert not is_allowed_recipient("x@eu.acme.example", allow)
    assert not is_allowed_recipient("x@acme.example.evil", allow)


def test_hold_rules():
    owners = ["dana@gmail.example", "helper+owner@carrierbots.example"]

    def is_known(a: str) -> bool:
        return a == "old@friend.example"

    assert recipients_needing_approval(["x@y.example"], RecipientRules(hold=False)) == []
    all_mode = RecipientRules(hold=True, mode="all", allow=["@acme.example"], owners=owners)
    assert recipients_needing_approval(["Dana@gmail.example", "helper+owner@carrierbots.example", "a@acme.example"], all_mode, is_known=is_known) == []
    assert recipients_needing_approval(["old@friend.example", "a@acme.example"], all_mode, is_known=is_known) == ["old@friend.example"]
    new_mode = RecipientRules(hold=True, mode="new_recipients", owners=owners)
    assert recipients_needing_approval(["old@friend.example"], new_mode, is_known=is_known) == []
    assert recipients_needing_approval(["old@friend.example", "New@Person.example", "new@person.example"], new_mode, is_known=is_known) == [
        "new@person.example"
    ]
    assert recipients_needing_approval(["old@friend.example"], new_mode) == ["old@friend.example"]
