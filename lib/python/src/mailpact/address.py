"""Email address helpers (RFC 5322 sec 3.4), kept small on purpose."""

from __future__ import annotations

import re
from dataclasses import dataclass

from .mime import decode_encoded_words, encode_words_if_needed


@dataclass(frozen=True)
class Address:
    """``address`` is the bare addr-spec; ``name`` is the decoded display name, if any."""

    address: str
    name: str | None = None

    def __str__(self) -> str:
        return format_address(self)


AddressInput = str | Address


def parse_address_list(value: str | None) -> list[Address]:
    """Parse a list such as 'Dana <dana@acme.example>, "Lee, Sam" <sam@x.example>'."""
    if not value:
        return []
    out: list[Address] = []
    buf = ""
    in_quote = in_angle = False
    depth = 0
    i = 0
    n = len(value)

    def flush() -> None:
        nonlocal buf
        a = _parse_one(buf)
        if a:
            out.append(a)
        buf = ""

    while i < n:
        c = value[i]
        if in_quote:
            buf += c
            if c == "\\" and i + 1 < n:
                i += 1
                buf += value[i]
            elif c == '"':
                in_quote = False
            i += 1
            continue
        if depth > 0:
            if c == "(":
                depth += 1
            elif c == ")":
                depth -= 1
            i += 1
            continue
        if c == "(":
            depth = 1
            i += 1
            continue
        if c == '"':
            in_quote = True
        elif c == "<":
            in_angle = True
        elif c == ">":
            in_angle = False
        elif not in_angle and c == ":":
            buf = ""  # group display name
            i += 1
            continue
        elif not in_angle and c in ",;":
            flush()
            i += 1
            continue
        buf += c
        i += 1
    flush()
    return out


def _parse_one(s: str) -> Address | None:
    t = s.strip()
    if not t:
        return None
    m = re.fullmatch(r"(.*)<([^>]*)>\s*", t, re.S)
    if m:
        address = m.group(2).strip()
        name = m.group(1).strip()
        if len(name) >= 2 and name.startswith('"') and name.endswith('"'):
            name = re.sub(r"\\(.)", r"\1", name[1:-1])
        name = decode_encoded_words(name).strip()
        return Address(address, name or None)
    return Address(t)


def to_address(a: AddressInput) -> Address:
    if isinstance(a, Address):
        return a
    parsed = parse_address_list(a)
    return parsed[0] if parsed else Address(a)


def format_address(a: AddressInput) -> str:
    """Format an address for a header, quoting or encoding the display name as needed."""
    addr = to_address(a)
    if not addr.name:
        return addr.address
    name = addr.name
    if not re.fullmatch(r"[\x20-\x7e]*", name):
        name = encode_words_if_needed(name)
    elif not re.fullmatch(r"[A-Za-z0-9!#$%&'*+\-/=?^_`{|}~ ]*", name):
        name = '"' + re.sub(r'(["\\])', r"\\\1", name) + '"'
    return f"{name} <{addr.address}>"


def format_address_list(items: list[AddressInput]) -> str:
    return ", ".join(format_address(a) for a in items)


def same_address(a: str, b: str) -> bool:
    """Compare two addresses case-insensitively, as nearly every mail system does."""
    return a.strip().lower() == b.strip().lower()


def domain_of(address: str) -> str:
    at = address.rfind("@")
    return "" if at == -1 else address[at + 1 :].lower().removesuffix(".")


def is_addr_spec(s: object) -> bool:
    """A deliberately loose addr-spec check."""
    return isinstance(s, str) and re.fullmatch(r"[^\s@<>()\",;]+@[^\s@<>()\",;]+", s) is not None
