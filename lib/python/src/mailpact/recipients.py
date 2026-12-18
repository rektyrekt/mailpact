"""Holding mail to new recipients (sender side).

An agent that can email anyone can be talked into emailing the wrong person. A simple
guard is to let the agent's person approve the first message to anyone new, and to let
them name addresses or whole domains that never need an OK. This module holds only the
rules, with no storage, so every implementation decides in exactly the same way. It
matches recipients.ts in the TypeScript library.
"""

from __future__ import annotations

import re
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from typing import Literal

from .address import domain_of, same_address

#: "all": every outgoing message waits for the person. "new_recipients": only mail to someone new.
HoldMode = Literal["all", "new_recipients"]

#: Most entries an allowed-recipients list may hold.
MAX_ALLOW_ENTRIES = 50

_DOMAIN_RE = re.compile(r"(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]")
_LOCAL_RE = re.compile(r"[a-z0-9!#$%&'*+/=?^_`{|}~.-]{1,64}")


@dataclass
class RecipientRules:
    #: Off: nothing is held by these rules (other checks, like money or contracts, still apply).
    hold: bool
    mode: HoldMode = "all"
    #: Cleaned entries from normalize_allow_entry: "name@domain" or "@domain".
    allow: list[str] = field(default_factory=list)
    #: The agent's own person or people (and any alias that reaches them). Never held.
    owners: list[str] = field(default_factory=list)


def normalize_allow_entry(entry: str) -> str | None:
    """Clean one allowed-recipients entry. "name@domain" stays an exact address. "@domain",
    "*@domain" and a bare "domain" all become "@domain", which matches that exact domain
    only (not its subdomains). Returns None for anything else."""
    e = entry.strip().lower()
    if not e:
        return None
    at = e.rfind("@")
    if at == -1:
        return f"@{e}" if _DOMAIN_RE.fullmatch(e) else None
    local, domain = e[:at], e[at + 1 :]
    if not _DOMAIN_RE.fullmatch(domain):
        return None
    if local in ("", "*"):
        return f"@{domain}"
    if not _LOCAL_RE.fullmatch(local) or local.startswith(".") or local.endswith(".") or ".." in local:
        return None
    return f"{local}@{domain}"


@dataclass
class AllowList:
    allow: list[str]
    invalid: list[str]
    too_many: bool


def normalize_allow_list(entries: Sequence[str]) -> AllowList:
    """Clean a whole list: lower-cased, duplicates dropped, at most MAX_ALLOW_ENTRIES.
    Entries that aren't an address or a domain are returned in ``invalid``."""
    allow: list[str] = []
    invalid: list[str] = []
    for raw in entries:
        n = normalize_allow_entry(raw)
        if n is None:
            invalid.append(raw)
        elif n not in allow:
            allow.append(n)
    return AllowList(allow, invalid, len(allow) > MAX_ALLOW_ENTRIES)


def is_allowed_recipient(address: str, allow: Sequence[str] = ()) -> bool:
    """Is this address covered by an allowed-recipients list (exact address, or "@" plus its exact domain)?"""
    a = address.strip().lower()
    return a in allow or f"@{domain_of(a)}" in allow


def recipients_needing_approval(recipients: Sequence[str], rules: RecipientRules, *, is_known: Callable[[str], bool] | None = None) -> list[str]:
    """Which recipients need the person's OK before this message may go out. An empty list
    means send now. If it is not empty, hold the WHOLE message. Mail the person already
    approved should skip this check.

    ``is_known`` says whether this agent already sent to an address successfully. Only the
    agent's own accepted sends count; someone who merely wrote in first does not, since a
    From address can be forged."""
    if not rules.hold:
        return []
    out: list[str] = []
    for r in recipients:
        a = r.strip().lower()
        if any(same_address(o, a) for o in rules.owners):
            continue
        if is_allowed_recipient(a, rules.allow):
            continue
        if rules.mode == "new_recipients" and is_known is not None and is_known(a):
            continue
        if a not in out:
            out.append(a)
    return out
