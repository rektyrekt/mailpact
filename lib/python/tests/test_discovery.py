from __future__ import annotations

import json

import pytest
from helpers import public_keys

from mailpact import (
    DiscoveryOptions,
    FetchResponse,
    MemoryRateLimiter,
    MemoryStopList,
    PolicyCache,
    check_send,
    discover,
    fetch_policy,
    keys_from_discovery,
    lookup_dns_record,
    parse_dns_record,
    validate_policy,
)

SPEC_POLICY = {
    "mailpact": "0.1",
    "accepts_agent_mail": True,
    "addresses": {"scheduling@acme.example": ["schedule.*", "info.request"], "ap@acme.example": ["document.send", "mailpact.*"]},
    "default": "human",
    "rate_limit": {"per_sender_per_day": 50},
    "require": ["mailpact-signature"],
    "keys": "https://acme.example/.well-known/mailpact-keys.json",
    "abuse_contact": "agent-abuse@acme.example",
}
POLICY_URL = "https://acme.example/.well-known/mailpact.json"
RECORD = {"_mailpact.acme.example": [[f"v=MAILPACT1; policy={POLICY_URL}"]]}


def fake_fetch(files, calls=None, headers=None):
    def fetch(url, timeout, max_bytes):
        if calls is not None:
            calls.append(url)
        if url not in files:
            return FetchResponse(404, {}, b"")
        return FetchResponse(200, headers or {}, json.dumps(files[url]).encode())

    return fetch


def resolver(records):
    return lambda name: records.get(name, [])


def test_parses_the_specs_record():
    r = parse_dns_record(f"v=MAILPACT1; policy={POLICY_URL}")
    assert r is not None and r.version == "MAILPACT1" and r.policy == POLICY_URL


def test_rejects_bad_records():
    for txt in (
        "v=MAILPACT2; policy=https://a.example/p.json",
        "v=MAILPACT1; policy=http://a.example/p.json",
        "policy=https://a.example/p.json; v=MAILPACT1",
        "v=spf1 -all",
    ):
        assert parse_dns_record(txt) is None, txt


def test_looks_up_joining_split_txt_strings():
    r = lookup_dns_record(
        "acme.example", resolver({"_mailpact.acme.example": [["v=MAILPACT1; policy=https://acme.example/", ".well-known/mailpact.json"], ["v=spf1 -all"]]})
    )
    assert r is not None and r.policy == POLICY_URL
    assert lookup_dns_record("none.example", resolver({})) is None
    two = {"_mailpact.two.example": [["v=MAILPACT1; policy=https://a.example/1"], ["v=MAILPACT1; policy=https://a.example/2"]]}
    assert lookup_dns_record("two.example", resolver(two)) is None


def test_validates_the_specs_policy():
    assert validate_policy(SPEC_POLICY) == (True, [])
    assert len(validate_policy({"mailpact": "0.1", "accepts_agent_mail": "yes", "keys": "http://x.example/k"})[1]) == 2


def test_only_https_and_valid_files():
    with pytest.raises(ValueError, match="HTTPS"):
        fetch_policy("http://acme.example/.well-known/mailpact.json", DiscoveryOptions(fetch=fake_fetch({})))
    with pytest.raises(ValueError, match="Invalid"):
        fetch_policy("https://acme.example/p.json", DiscoveryOptions(fetch=fake_fetch({"https://acme.example/p.json": {"nope": 1}})))


def test_refuses_documents_that_are_too_big():
    big = DiscoveryOptions(fetch=lambda url, t, n: FetchResponse(200, {}, b" " * (n + 1)))
    with pytest.raises(ValueError, match="larger than"):
        fetch_policy("https://big.example/p.json", big)
    declared = DiscoveryOptions(fetch=lambda url, t, n: FetchResponse(200, {"Content-Length": "99999999"}, b"{}"))
    with pytest.raises(ValueError, match="larger than"):
        fetch_policy("https://big.example/p.json", declared)


def test_discovers_and_caches_for_at_most_24_hours():
    now = [0.0]
    calls: list[str] = []
    cache = PolicyCache(
        DiscoveryOptions(resolve_txt=resolver(RECORD), fetch=fake_fetch({POLICY_URL: SPEC_POLICY}, calls, {"cache-control": "max-age=999999"})),
        now=lambda: now[0],
    )
    assert cache.get("acme.example").policy == SPEC_POLICY
    now[0] = 23 * 3600
    cache.get("ACME.example")
    assert len(calls) == 1
    now[0] = 24 * 3600 + 1
    cache.get("acme.example")
    assert len(calls) == 2


def test_honors_a_shorter_max_age():
    r = discover(
        "acme.example",
        DiscoveryOptions(resolve_txt=resolver(RECORD), fetch=fake_fetch({POLICY_URL: SPEC_POLICY}, headers={"cache-control": "public, max-age=60"})),
        now=0,
    )
    assert r.expires_at == 60


def test_finds_the_senders_keys_through_the_policy():
    files = {POLICY_URL: SPEC_POLICY, "https://acme.example/.well-known/mailpact-keys.json": public_keys("acme.example")}
    cache = PolicyCache(DiscoveryOptions(resolve_txt=resolver(RECORD), fetch=fake_fetch(files)))
    assert keys_from_discovery(cache)("acme.example") == public_keys("acme.example")


def test_check_send_follows_the_policy():
    assert check_send(None, "sam@smallfirm.example").mode == "human"
    c = check_send(SPEC_POLICY, "scheduling@acme.example", intent_type="schedule.propose")
    assert c.mode == "agent" and c.require_signature
    assert check_send(SPEC_POLICY, "scheduling@acme.example", intent_type="document.send").mode == "human"
    assert check_send(SPEC_POLICY, "ceo@acme.example", intent_type="schedule.propose").mode == "human"
    assert check_send({**SPEC_POLICY, "accepts_agent_mail": False}, "scheduling@acme.example").mode == "human"


def test_stop_list_and_rate_limit():
    stop = MemoryStopList()
    stop.add("Scheduling@acme.example")
    assert check_send(SPEC_POLICY, "scheduling@acme.example", stop_list=stop).mode == "refuse"
    now = [0.0]
    rl = MemoryRateLimiter(lambda: now[0])
    policy = {**SPEC_POLICY, "rate_limit": {"per_sender_per_day": 2}}
    kw = dict(rate_limiter=rl, sender="scheduler@globex.example", intent_type="schedule.propose")
    rl.record("scheduler@globex.example", "acme.example")
    assert check_send(policy, "scheduling@acme.example", **kw).mode == "agent"
    rl.record("scheduler@globex.example", "acme.example")
    assert check_send(policy, "scheduling@acme.example", **kw).mode == "refuse"
    now[0] = 24 * 3600 + 1
    assert check_send(policy, "scheduling@acme.example", **kw).mode == "agent"
