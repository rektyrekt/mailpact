"""Layer 3: discovery. A domain publishes

    _mailpact.<domain> TXT "v=MAILPACT1; policy=https://<domain>/.well-known/mailpact.json"

and a JSON policy file saying what agent mail it accepts. A domain that only sends
can publish just its signing keys: "v=MAILPACT1; keys=https://..." in DNS, or a file at
https://<domain>/.well-known/mailpact-keys.json.
"""

from __future__ import annotations

import json
import re
import time
import urllib.error
import urllib.request
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from typing import Any, Literal, Protocol
from urllib.parse import urlsplit

from .address import domain_of, is_addr_spec, same_address
from .intent import type_matches
from .signature import validate_keys_file

DNS_LABEL = "_mailpact"
DNS_VERSION = "MAILPACT1"
WELL_KNOWN_PATH = "/.well-known/mailpact.json"
#: Where a domain's signing keys are looked for when neither DNS nor its policy names a keys URL.
WELL_KNOWN_KEYS_PATH = "/.well-known/mailpact-keys.json"
#: Keys files may be cached for at most 1 hour, so a revoked key stops working quickly.
MAX_KEYS_CACHE_SECONDS = 60 * 60
#: Policies may be cached for at most 24 hours.
MAX_POLICY_CACHE_SECONDS = 24 * 60 * 60
MAX_DOCUMENT_BYTES = 64 * 1024

#: Returns the TXT records at a name, each as its list of strings. Return [] when there are none.
TxtResolver = Callable[[str], list[list[str]]]


@dataclass
class FetchResponse:
    status: int
    headers: Mapping[str, str]
    body: bytes


#: fetch(url, timeout_seconds, max_bytes) -> FetchResponse. Must not follow redirects.
Fetcher = Callable[[str, float, int], FetchResponse]


@dataclass
class DnsRecord:
    #: HTTPS URL of the policy file. None for a send-only domain.
    policy: str | None
    #: All tags, including unknown ones (kept for forward compatibility).
    tags: dict[str, str]
    version: str = DNS_VERSION
    #: HTTPS URL of mailpact-keys.json.
    keys: str | None = None


def is_https_url(u: object) -> bool:
    if not isinstance(u, str):
        return False
    try:
        parts = urlsplit(u)
    except ValueError:
        return False
    return parts.scheme.lower() == "https" and bool(parts.hostname)


def parse_dns_record(txt: str) -> DnsRecord | None:
    """Parse one TXT record value. Returns None if it is not a valid Mailpact record."""
    tags: dict[str, str] = {}
    pieces = [p.strip() for p in txt.split(";") if p.strip()]
    for p in pieces:
        eq = p.find("=")
        if eq == -1:
            return None
        tags[p[:eq].strip().lower()] = p[eq + 1 :].strip()
    # Like DMARC, the version tag must come first.
    if not pieces or not pieces[0].lower().startswith("v=") or tags.get("v") != DNS_VERSION:
        return None
    # At least one of policy (what this domain accepts) and keys (how to check what it signs).
    policy = tags.get("policy") or None
    keys = tags.get("keys") or None
    if not policy and not keys:
        return None
    if (policy is not None and not is_https_url(policy)) or (keys is not None and not is_https_url(keys)):
        return None
    return DnsRecord(policy, tags, keys=keys)


def default_resolve_txt(name: str) -> list[list[str]]:
    """TXT lookup with dnspython (pip install "mailpact[dns]")."""
    try:
        import dns.resolver
    except ImportError as e:  # pragma: no cover - depends on the environment
        raise RuntimeError('DNS lookups need dnspython: pip install "mailpact[dns]", or pass resolve_txt') from e
    try:
        answer = dns.resolver.resolve(name, "TXT")
    except (dns.resolver.NXDOMAIN, dns.resolver.NoAnswer):
        return []
    return [[s.decode("utf-8", errors="replace") for s in r.strings] for r in answer]


def lookup_dns_record(domain: str, resolve_txt: TxtResolver | None = None) -> DnsRecord | None:
    """Look up _mailpact.<domain>. Returns None when the domain has not opted in
    (no record, or not exactly one valid record)."""
    records = (resolve_txt or default_resolve_txt)(f"{DNS_LABEL}.{domain.rstrip('.')}")
    valid = [r for r in (parse_dns_record("".join(chunks)) for chunks in records) if r is not None]
    return valid[0] if len(valid) == 1 else None


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args: Any, **kwargs: Any) -> None:  # noqa: D102
        return None


def default_fetch(url: str, timeout: float, max_bytes: int) -> FetchResponse:
    """GET with urllib: no redirects, stops reading past max_bytes."""
    opener = urllib.request.build_opener(_NoRedirect)
    req = urllib.request.Request(url, headers={"Accept": "application/json", "User-Agent": "mailpact-python"})
    try:
        res = opener.open(req, timeout=timeout)
    except urllib.error.HTTPError as e:
        return FetchResponse(e.code, dict(e.headers or {}), b"")
    with res:
        body = res.read(max_bytes + 1)
        return FetchResponse(res.status, {k.lower(): v for k, v in res.headers.items()}, body)


@dataclass
class DiscoveryOptions:
    resolve_txt: TxtResolver | None = None
    fetch: Fetcher | None = None
    #: Seconds; default 10.
    timeout: float = 10.0


def _fetch_json(url: str, opts: DiscoveryOptions) -> tuple[Any, float | None]:
    if not is_https_url(url):
        raise ValueError(f"Refusing non-HTTPS URL {url}")
    # Redirects are not followed, so a policy cannot bounce to plain HTTP or another host unnoticed.
    res = (opts.fetch or default_fetch)(url, opts.timeout, MAX_DOCUMENT_BYTES)
    if not 200 <= res.status < 300:
        raise ValueError(f"GET {url} returned HTTP {res.status}")
    headers = {k.lower(): v for k, v in res.headers.items()}
    try:
        declared = int(headers.get("content-length", "0"))
    except ValueError:
        declared = 0
    if declared > MAX_DOCUMENT_BYTES or len(res.body) > MAX_DOCUMENT_BYTES:
        raise ValueError(f"{url} is larger than {MAX_DOCUMENT_BYTES} bytes")
    m = re.search(r"max-age=(\d+)", headers.get("cache-control", ""), re.I)
    return json.loads(res.body.decode("utf-8")), (float(m.group(1)) if m else None)


def validate_policy(obj: object) -> tuple[bool, list[str]]:
    if not isinstance(obj, Mapping):
        return False, ["policy must be a JSON object"]
    p = obj
    errors: list[str] = []
    if not isinstance(p.get("mailpact"), str):
        errors.append("mailpact (version) is required")
    if not isinstance(p.get("accepts_agent_mail"), bool):
        errors.append("accepts_agent_mail must be true or false")
    if "addresses" in p:
        if not isinstance(p["addresses"], Mapping):
            errors.append("addresses must be an object")
        else:
            for addr, types in p["addresses"].items():
                if not is_addr_spec(addr):
                    errors.append(f'addresses: "{addr}" is not an email address')
                if not isinstance(types, list) or not all(isinstance(t, str) for t in types):
                    errors.append(f"addresses.{addr} must be a list of intent types")
    if "default" in p and not isinstance(p["default"], str):
        errors.append("default must be a string")
    if "rate_limit" in p:
        r = p["rate_limit"]
        if not isinstance(r, Mapping):
            errors.append("rate_limit must be an object")
        elif "per_sender_per_day" in r and (
            not isinstance(r["per_sender_per_day"], int) or isinstance(r["per_sender_per_day"], bool) or r["per_sender_per_day"] < 0
        ):
            errors.append("rate_limit.per_sender_per_day must be a whole number")
    if "require" in p and (not isinstance(p["require"], list) or not all(isinstance(x, str) for x in p["require"])):
        errors.append("require must be a list of strings")
    if "keys" in p and not is_https_url(p["keys"]):
        errors.append("keys must be an HTTPS URL")
    if "abuse_contact" in p and not is_addr_spec(p["abuse_contact"]):
        errors.append("abuse_contact must be an email address")
    return not errors, errors


def fetch_policy(url: str, opts: DiscoveryOptions | None = None) -> tuple[dict[str, Any], float | None]:
    """Fetch and validate a policy. Returns (policy, max_age_seconds or None)."""
    data, max_age = _fetch_json(url, opts or DiscoveryOptions())
    ok, errors = validate_policy(data)
    if not ok:
        raise ValueError(f"Invalid Mailpact policy at {url}: " + "; ".join(errors))
    return data, max_age


def fetch_keys(url: str, opts: DiscoveryOptions | None = None) -> dict[str, Any]:
    return _fetch_keys_with_age(url, opts or DiscoveryOptions())[0]


def _fetch_keys_with_age(url: str, opts: DiscoveryOptions) -> tuple[dict[str, Any], float | None]:
    data, max_age = _fetch_json(url, opts)
    ok, errors = validate_keys_file(data)
    if not ok:
        raise ValueError(f"Invalid mailpact-keys.json at {url}: " + "; ".join(errors))
    return dict(data), max_age


@dataclass
class DiscoveryResult:
    domain: str
    record: DnsRecord | None
    #: None when the domain has not opted in to receiving agent mail (no record, or a send-only record).
    policy: dict[str, Any] | None
    fetched_at: float
    expires_at: float


def discover(domain: str, opts: DiscoveryOptions | None = None, *, now: float | None = None, ttl: float | None = None) -> DiscoveryResult:
    o = opts or DiscoveryOptions()
    t = time.time() if now is None else now
    life = min(ttl if ttl is not None else MAX_POLICY_CACHE_SECONDS, MAX_POLICY_CACHE_SECONDS)
    record = lookup_dns_record(domain, o.resolve_txt)
    if record is None:
        return DiscoveryResult(domain, None, None, t, t + life)
    if record.policy is None:
        return DiscoveryResult(domain, record, None, t, t + life)
    policy, max_age = fetch_policy(record.policy, o)
    return DiscoveryResult(domain, record, policy, t, t + min(life, max_age if max_age is not None else life))


class PolicyCache:
    """Discover a domain's Mailpact policy, with a cache that never keeps an entry
    longer than 24 hours (spec Layer 3)."""

    def __init__(self, opts: DiscoveryOptions | None = None, *, now: Callable[[], float] = time.time, ttl: float | None = None) -> None:
        self.opts = opts or DiscoveryOptions()
        self._now = now
        self._ttl = ttl
        self._entries: dict[str, DiscoveryResult] = {}

    def get(self, domain: str) -> DiscoveryResult:
        d = domain.lower().rstrip(".")
        hit = self._entries.get(d)
        if hit and hit.expires_at > self._now():
            return hit
        result = discover(d, self.opts, now=self._now(), ttl=self._ttl)
        self._entries[d] = result
        return result

    def clear(self) -> None:
        self._entries.clear()


# ---------------------------------------------------------------------------
# Deciding how to send

SendMode = Literal["agent", "human", "refuse"]


class StopList(Protocol):
    def has(self, address: str) -> bool: ...
    def add(self, address: str) -> None: ...


class RateLimiter(Protocol):
    def count(self, sender: str, recipient_domain: str) -> int: ...
    def record(self, sender: str, recipient_domain: str) -> None: ...


@dataclass
class SendCheck:
    """mode: "agent" (send structured mail), "human" (disclosed mail only, no intent) or "refuse"."""

    mode: SendMode
    reasons: list[str] = field(default_factory=list)
    #: True when the receiver requires a Mailpact-Signature.
    require_signature: bool = False


def check_send(
    policy: Mapping[str, Any] | None,
    recipient: str,
    *,
    intent_type: str | None = None,
    stop_list: StopList | None = None,
    rate_limiter: RateLimiter | None = None,
    sender: str | None = None,
) -> SendCheck:
    """Decide how to send to ``recipient`` given its domain's policy (None = not opted in).
    Does not count against the rate limit; call rate_limiter.record() after sending."""
    if stop_list is not None and stop_list.has(recipient):
        return SendCheck("refuse", ["recipient asked this agent to stop"])
    require_signature = bool(policy and "mailpact-signature" in (policy.get("require") or []))
    if policy and rate_limiter is not None and sender:
        limit = (policy.get("rate_limit") or {}).get("per_sender_per_day")
        if limit is not None and rate_limiter.count(sender, domain_of(recipient)) >= limit:
            return SendCheck("refuse", [f"rate limit of {limit} messages per day reached"], require_signature)
    if not policy:
        return SendCheck("human", ["domain has no Mailpact policy; treat the recipient as a person"], require_signature)
    if not policy.get("accepts_agent_mail"):
        return SendCheck("human", ["domain does not accept agent mail"], require_signature)
    entry = next(((a, t) for a, t in (policy.get("addresses") or {}).items() if same_address(a, recipient)), None)
    if entry is None:
        return SendCheck("human", [f'address not listed; default is "{policy.get("default", "human")}"'], require_signature)
    if intent_type is None:
        return SendCheck("agent", ["address accepts agent mail"], require_signature)
    if any(type_matches(p, intent_type) for p in entry[1]):
        return SendCheck("agent", [f"address accepts {intent_type}"], require_signature)
    return SendCheck("human", [f"address does not accept {intent_type}"], require_signature)


class MemoryStopList:
    def __init__(self) -> None:
        self._set: set[str] = set()

    def has(self, address: str) -> bool:
        return address.strip().lower() in self._set

    def add(self, address: str) -> None:
        self._set.add(address.strip().lower())


class MemoryRateLimiter:
    """Counts sends per sender per recipient domain over a rolling 24 hours."""

    def __init__(self, now: Callable[[], float] = time.time) -> None:
        self._now = now
        self._log: dict[str, list[float]] = {}

    @staticmethod
    def _key(s: str, d: str) -> str:
        return f"{s.lower()}|{d.lower()}"

    def count(self, sender: str, recipient_domain: str) -> int:
        cutoff = self._now() - 24 * 60 * 60
        k = self._key(sender, recipient_domain)
        times = [t for t in self._log.get(k, []) if t > cutoff]
        self._log[k] = times
        return len(times)

    def record(self, sender: str, recipient_domain: str) -> None:
        self._log.setdefault(self._key(sender, recipient_domain), []).append(self._now())


def keys_url_for(d: DiscoveryResult) -> tuple[str, Literal["dns", "policy", "well-known"]]:
    """Where to fetch a domain's signing keys, in the spec's order: the keys= tag of its DNS
    record, then the policy's "keys", then https://<domain>/.well-known/mailpact-keys.json."""
    if d.record is not None and d.record.keys:
        return d.record.keys, "dns"
    if d.policy and d.policy.get("keys"):
        return str(d.policy["keys"]), "policy"
    return f"https://{d.domain}{WELL_KNOWN_KEYS_PATH}", "well-known"


def keys_from_discovery(
    cache: PolicyCache, opts: DiscoveryOptions | None = None, *, now: Callable[[], float] = time.time
) -> Callable[[str], dict[str, Any] | None]:
    """Make a key lookup for evaluate_incoming: finds the sender domain's keys URL (DNS keys=
    tag, policy "keys", or the well-known path) and fetches mailpact-keys.json. Keys are cached
    for at most 1 hour (less if the server's Cache-Control says so), so revocations take effect
    quickly. A domain with no keys file anywhere gives None."""
    key_cache: dict[str, tuple[dict[str, Any] | None, float]] = {}

    def lookup(domain: str) -> dict[str, Any] | None:
        d = cache.get(domain)
        url, source = keys_url_for(d)
        hit = key_cache.get(url)
        if hit and hit[1] > now():
            return hit[0]
        keys: dict[str, Any] | None
        max_age: float | None = None
        try:
            keys, max_age = _fetch_keys_with_age(url, opts or cache.opts)
        except Exception:
            # Only the well-known guess may be missing; a URL the domain named must work.
            if source != "well-known":
                raise
            keys = None
        key_cache[url] = (keys, now() + min(MAX_KEYS_CACHE_SECONDS, max_age if max_age is not None else MAX_KEYS_CACHE_SECONDS))
        return keys

    return lookup
