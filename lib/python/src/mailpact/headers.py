"""Layer 1: disclosure headers, plus what DKIM must cover and how to read a
receiver's own authentication results."""

from __future__ import annotations

import base64
import json
import re
from dataclasses import dataclass, field
from typing import Any, Literal

from .address import Address, domain_of, parse_address_list
from .mime import Header, get_header, get_headers

Autonomy = Literal["autonomous", "human-reviewed", "human-approved"]
AUTONOMY_VALUES: tuple[str, ...] = ("autonomous", "human-reviewed", "human-approved")

#: Receivers MUST NOT auto-reply once Mailpact-Hops reaches this value.
MAX_HOPS = 10


@dataclass
class Disclosure:
    #: True if Agent-of or Agent-attribution is present.
    is_agent: bool
    agent_of: list[Address]
    #: Decoded Agent-attribution JSON, or None.
    agent_attribution: Any
    version: str | None
    autonomy: str | None
    #: Mailpact-Hops, 0 when absent. Malformed values are reported and read as MAX_HOPS.
    hops: int
    auto_submitted: str | None
    ai_processing_preference: str | None
    signature: str | None
    list_unsubscribe: str | None
    list_unsubscribe_post: str | None
    #: Spec violations found while reading the headers.
    problems: list[str] = field(default_factory=list)


def encode_agent_attribution(value: Any) -> str:
    return base64.b64encode(json.dumps(value, separators=(",", ":"), ensure_ascii=False).encode("utf-8")).decode("ascii")


def decode_agent_attribution(value: str) -> Any:
    return json.loads(base64.b64decode(re.sub(r"\s+", "", value), validate=True).decode("utf-8"))


def _strip(v: str | None) -> str | None:
    return None if v is None else v.strip()


def read_disclosure(headers: list[Header]) -> Disclosure:
    problems: list[str] = []
    agent_of_raw = get_headers(headers, "Agent-of")
    agent_of = [a for v in agent_of_raw for a in parse_address_list(v)]
    attribution: Any = None
    attr = get_header(headers, "Agent-attribution")
    if attr is not None:
        try:
            attribution = decode_agent_attribution(attr)
        except (ValueError, UnicodeDecodeError):
            problems.append("Agent-attribution is not base64-encoded JSON")
    is_agent = bool(agent_of_raw) or attr is not None
    version = _strip(get_header(headers, "Mailpact-Version"))
    autonomy_raw = _strip(get_header(headers, "Mailpact-Autonomy"))
    autonomy_raw = autonomy_raw.lower() if autonomy_raw is not None else None
    autonomy = autonomy_raw if autonomy_raw in AUTONOMY_VALUES else None
    if autonomy_raw is not None and autonomy is None:
        problems.append(f'Mailpact-Autonomy has unknown value "{autonomy_raw}"')
    hops_raw = _strip(get_header(headers, "Mailpact-Hops"))
    hops = 0
    if hops_raw is not None:
        if re.fullmatch(r"\d{1,4}", hops_raw):
            hops = int(hops_raw)
        else:
            problems.append("Mailpact-Hops is not a number; treating it as the limit")
            hops = MAX_HOPS
    if version is not None or autonomy_raw is not None:
        if not agent_of:
            problems.append("Agent-of is required")
        if version is None:
            problems.append("Mailpact-Version is required")
        if autonomy_raw is None:
            problems.append("Mailpact-Autonomy is required")
    auto = _strip(get_header(headers, "Auto-Submitted"))
    sig = get_header(headers, "Mailpact-Signature")
    return Disclosure(
        is_agent=is_agent,
        agent_of=agent_of,
        agent_attribution=attribution,
        version=version,
        autonomy=autonomy,
        hops=hops,
        auto_submitted=auto.lower() if auto is not None else None,
        ai_processing_preference=_strip(get_header(headers, "AI-Processing-Preference")),
        signature=re.sub(r"\s+", "", sig) if sig is not None else None,
        list_unsubscribe=get_header(headers, "List-Unsubscribe"),
        list_unsubscribe_post=get_header(headers, "List-Unsubscribe-Post"),
        problems=problems,
    )


# ---------------------------------------------------------------------------
# DKIM


def dkim_headers_to_sign(headers: list[Header]) -> list[str]:
    """Header fields the sender's DKIM signature MUST cover: From, Agent-of,
    Agent-attribution (when present) and every Mailpact-* field, plus the usual
    good-practice fields that are present. Pass the result to your DKIM signer."""
    names: list[str] = ["From"]
    seen = {"from"}

    def add(n: str) -> None:
        if n.lower() not in seen:
            seen.add(n.lower())
            names.append(n)

    for h in headers:
        n = h.name.lower()
        if n in ("agent-of", "agent-attribution") or n.startswith("mailpact-"):
            add(h.name)
    for n in ("To", "Subject", "Date", "Message-ID", "Auto-Submitted", "In-Reply-To", "References"):
        if get_header(headers, n) is not None:
            add(n)
    return names


@dataclass
class DkimSignatureTags:
    d: str | None
    s: str | None
    h: list[str]
    #: The signature itself (b=), without spaces.
    b: str | None = None


def parse_dkim_signature(value: str) -> DkimSignatureTags:
    tags: dict[str, str] = {}
    for part in value.split(";"):
        eq = part.find("=")
        if eq == -1:
            continue
        tags[part[:eq].strip().lower()] = re.sub(r"\s+", "", part[eq + 1 :])
    d = tags.get("d")
    return DkimSignatureTags(
        d=d.lower() if d else None,
        s=tags.get("s"),
        h=[x.lower() for x in tags.get("h", "").split(":") if x],
        b=tags.get("b") or None,
    )


def relaxed_aligned(a: str, b: str) -> bool:
    """Relaxed alignment, approximated without the Public Suffix List: same domain or parent/child."""
    x, y = a.lower(), b.lower()
    return x == y or x.endswith("." + y) or y.endswith("." + x)


@dataclass
class DkimResult:
    result: str
    domain: str | None = None
    #: header.b: the first characters of the signature this result is for.
    b: str | None = None


@dataclass
class AuthResults:
    dkim: list[DkimResult] = field(default_factory=list)
    spf: str | None = None
    dmarc: str | None = None


@dataclass
class DkimCoverage:
    #: True if some DKIM-Signature aligned with the From domain lists every required field.
    ok: bool
    #: Required fields not covered by the best aligned signature.
    missing: list[str]
    #: d= of the signature that was checked, if any.
    domain: str | None = None


def check_dkim_coverage(headers: list[Header], from_address: str, auth: AuthResults | None = None) -> DkimCoverage:
    """Check that a DKIM-Signature aligned with the From domain covers the disclosure
    headers. This only inspects h=; whether the signature verifies must come from
    your mail server (see read_authentication_results)."""
    required: list[str] = ["from"]
    for h in headers:
        n = h.name.lower()
        if (n in ("agent-of", "agent-attribution") or n.startswith("mailpact-")) and n not in required:
            required.append(n)
    from_domain = domain_of(from_address)
    # With your mail server's results, only a signature that actually passed counts.
    aligned = [r for r in (auth.dkim if auth else []) if r.domain is not None and relaxed_aligned(r.domain, from_domain)]
    passed_b = [r.b for r in aligned if r.result == "pass" and r.b]
    any_failed = any(r.result != "pass" for r in aligned)

    def counts(sig: DkimSignatureTags) -> bool:
        if auth is None:
            return True
        if passed_b:
            return bool(sig.b) and any(sig.b.startswith(b) for b in passed_b)  # type: ignore[union-attr]
        return any(r.result == "pass" for r in aligned) and not any_failed

    best = DkimCoverage(ok=False, missing=list(required))
    for v in get_headers(headers, "DKIM-Signature"):
        sig = parse_dkim_signature(v)
        if not sig.d or not relaxed_aligned(sig.d, from_domain) or not counts(sig):
            continue
        missing = [r for r in required if r not in sig.h]
        if len(missing) < len(best.missing) or best.domain is None:
            best = DkimCoverage(ok=not missing, missing=missing, domain=sig.d)
    return best


# ---------------------------------------------------------------------------
# Authentication-Results (RFC 8601)


def read_authentication_results(headers: list[Header], trusted_authserv_id: str) -> AuthResults:
    """Read the Authentication-Results header added by YOUR OWN mail server.
    Headers from any other authserv-id are ignored, because senders can forge them."""
    out = AuthResults()
    for raw in get_headers(headers, "Authentication-Results"):
        value = re.sub(r"\([^)]*\)", " ", raw)
        id_part, *rest = value.split(";")
        words = id_part.strip().split()
        authserv_id = words[0].lower() if words else ""
        if authserv_id != trusted_authserv_id.lower():
            continue
        for clause in rest:
            m = re.match(r"\s*([a-z0-9-]+)\s*=\s*([a-z0-9-]+)(.*)$", clause, re.I | re.S)
            if not m:
                continue
            method, result, props = m.group(1).lower(), m.group(2).lower(), m.group(3) or ""
            if method == "dkim":
                # Servers report the signing domain as header.d or as header.i (@example.com).
                dm = re.search(r"header\.d\s*=\s*([^\s;]+)", props, re.I) or re.search(r"header\.i\s*=\s*[^\s;@]*@([^\s;]+)", props, re.I)
                bm = re.search(r'header\.b\s*=\s*"?([A-Za-z0-9+/=]+)"?', props, re.I)
                out.dkim.append(DkimResult(result, dm.group(1).lower() if dm else None, bm.group(1) if bm else None))
            elif method == "spf":
                out.spf = result
            elif method == "dmarc":
                out.dmarc = result
    return out


def agent_of_alignment(agent_of: list[Address], auth: AuthResults) -> tuple[list[str], list[str]]:
    """Which Agent-of addresses a receiver may rely on
    (draft-chuang-agent-attribution-header-fields-01, section 2.1): those whose domain
    aligns (DMARC relaxed) with the domain of a passing DKIM signature. Others are
    only claims. Pass the results of YOUR OWN mail server. Returns (aligned, unaligned)."""
    passing = [d.domain for d in auth.dkim if d.result == "pass" and d.domain]
    aligned: list[str] = []
    unaligned: list[str] = []
    for a in agent_of:
        (aligned if any(relaxed_aligned(d, domain_of(a.address)) for d in passing) else unaligned).append(a.address)
    return aligned, unaligned


def sender_authenticated(auth: AuthResults, from_address: str) -> bool:
    """The sender passes Layer 4's base check: DMARC pass and an aligned DKIM pass."""
    from_domain = domain_of(from_address)
    aligned = any(d.result == "pass" and d.domain is not None and relaxed_aligned(d.domain, from_domain) for d in auth.dkim)
    return auth.dmarc == "pass" and aligned
