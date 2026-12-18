"""Layer 2: the Mailpact Intent object (JSON-LD, aligned with IETF structured email)."""

from __future__ import annotations

import json
import re
import uuid
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field
from datetime import datetime, timezone
from enum import Enum
from typing import Any

from .address import is_addr_spec

MAILPACT_VERSION = "0.1"
MAILPACT_CONTEXT = "https://w3id.org/mailpact/ns/0.1"

#: The v0.1 core intent catalog.
CORE_INTENT_TYPES: tuple[str, ...] = (
    "info.share",
    "info.request",
    "action.request",
    "schedule.propose",
    "schedule.accept",
    "schedule.decline",
    "schedule.counter",
    "document.send",
    "task.status",
    "mailpact.ack",
    "mailpact.reject",
    "mailpact.stop",
)

#: An intent is a plain JSON object (dict). Field names follow the spec.
Intent = dict[str, Any]


def rfc3339(d: datetime) -> str:
    """RFC 3339 in UTC with second precision, e.g. 2026-12-08T14:02:00Z."""
    if d.tzinfo is None:
        d = d.replace(tzinfo=timezone.utc)
    return d.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _as_time(v: datetime | str) -> str:
    return v if isinstance(v, str) else rfc3339(v)


_RFC3339 = re.compile(r"\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-]\d{2}:\d{2})")
_TYPE_RE = re.compile(r"[a-z0-9][a-z0-9-]*(\.[a-z0-9][a-z0-9_-]*)+", re.I)


def parse_rfc3339(v: str) -> datetime:
    """Parse an RFC 3339 time into an aware datetime (raises ValueError)."""
    if not _RFC3339.fullmatch(v):
        raise ValueError(f"not an RFC 3339 time: {v}")
    s = v.upper().replace("Z", "+00:00")
    # Python before 3.11 accepts only 3 or 6 fraction digits.
    s = re.sub(r"\.(\d+)", lambda m: "." + (m.group(1) + "000000")[:6], s)
    return datetime.fromisoformat(s)


def is_rfc3339(v: object) -> bool:
    if not isinstance(v, str):
        return False
    try:
        parse_rfc3339(v)
        return True
    except ValueError:
        return False


def is_valid_intent_type(t: object) -> bool:
    return isinstance(t, str) and _TYPE_RE.fullmatch(t) is not None


@dataclass
class ValidationResult:
    ok: bool
    errors: list[str] = field(default_factory=list)

    def __bool__(self) -> bool:
        return self.ok


class _Unset(Enum):
    UNSET = 0


def create_intent(
    *,
    type: str,
    summary: str,
    from_: str,
    to: Iterable[str],
    data: Mapping[str, Any] | None = None,
    in_reply_to: str | None | _Unset = _Unset.UNSET,
    reply_types: Iterable[str] | None = None,
    requires: str | None = None,
    expires: datetime | str | None = None,
    id: str | None = None,
    created: datetime | str | None = None,
) -> Intent:
    """Build an Intent with the fixed fields filled in. Field order matches the spec example.

    ``in_reply_to`` is left out unless given; pass None to write ``"in_reply_to": null``.
    """
    intent: dict[str, Any] = {
        "@context": MAILPACT_CONTEXT,
        "@type": "Intent",
        "mailpact": MAILPACT_VERSION,
        "id": id or f"urn:uuid:{uuid.uuid4()}",
        "type": type,
        "summary": summary,
        "from": from_,
        "to": list(to),
        "created": _as_time(created if created is not None else datetime.now(timezone.utc)),
    }
    if data is not None:
        intent["data"] = dict(data)
    if not isinstance(in_reply_to, _Unset):
        intent["in_reply_to"] = in_reply_to
    if reply_types is not None:
        intent["reply_types"] = list(reply_types)
    if requires is not None:
        intent["requires"] = requires
    if expires is not None:
        intent["expires"] = _as_time(expires)
    v = validate_intent(intent)
    if not v.ok:
        raise ValueError("Invalid intent: " + "; ".join(v.errors))
    return intent


def validate_intent(obj: object) -> ValidationResult:
    """Check an object against the v0.1 Intent rules. Unknown extra fields are allowed."""
    if not isinstance(obj, Mapping):
        return ValidationResult(False, ["intent must be a JSON object"])
    o = obj
    errors: list[str] = []
    if o.get("@context") != MAILPACT_CONTEXT:
        errors.append(f"@context must be exactly {MAILPACT_CONTEXT}")
    if o.get("@type") != "Intent":
        errors.append("@type must be Intent")
    if o.get("mailpact") != MAILPACT_VERSION:
        errors.append(f'mailpact must be "{MAILPACT_VERSION}"')
    if not isinstance(o.get("id"), str) or not o["id"].strip():
        errors.append("id must be a non-empty string")
    if not is_valid_intent_type(o.get("type")):
        errors.append("type must be a dotted intent type such as schedule.propose")
    summary = o.get("summary")
    if not isinstance(summary, str) or not summary.strip():
        errors.append("summary must be a non-empty string")
    elif re.search(r"[\r\n]", summary):
        errors.append("summary must be one line")
    if not is_addr_spec(o.get("from")):
        errors.append("from must be an email address")
    to = o.get("to")
    if not isinstance(to, list) or not to or not all(is_addr_spec(x) for x in to):
        errors.append("to must be a non-empty array of email addresses")
    if not is_rfc3339(o.get("created")):
        errors.append("created must be an RFC 3339 time")
    if "data" in o and not isinstance(o["data"], Mapping):
        errors.append("data must be an object")
    if "in_reply_to" in o and o["in_reply_to"] is not None and not isinstance(o["in_reply_to"], str):
        errors.append("in_reply_to must be a string or null")
    if "reply_types" in o and (not isinstance(o["reply_types"], list) or not all(is_valid_intent_type(t) for t in o["reply_types"])):
        errors.append("reply_types must be an array of intent types")
    if "requires" in o and o["requires"] not in ("none", "human-approval"):
        errors.append('requires must be "none" or "human-approval"')
    if "expires" in o and not is_rfc3339(o["expires"]):
        errors.append("expires must be an RFC 3339 time")
    return ValidationResult(not errors, errors)


@dataclass
class ExtractedIntent:
    intent: Any = None
    others: list[Any] = field(default_factory=list)
    error: str | None = None


def extract_intent(value: object) -> ExtractedIntent:
    """Extract the single Intent from a decoded JSON-LD value: either the Intent itself,
    or an object with "@context" and "@graph" in which exactly one node is an Intent."""
    if not isinstance(value, Mapping):
        return ExtractedIntent(error="JSON-LD part must be an object")
    graph = value.get("@graph")
    if not isinstance(graph, list):
        return ExtractedIntent(intent=value)
    if value.get("@context") != MAILPACT_CONTEXT:
        return ExtractedIntent(error=f"@context must be exactly {MAILPACT_CONTEXT}")
    intents = [n for n in graph if isinstance(n, Mapping) and n.get("@type") == "Intent"]
    if len(intents) != 1:
        return ExtractedIntent(error="@graph must hold exactly one Intent")
    others = [n for n in graph if n is not intents[0]]
    # Nodes inside @graph inherit the top-level context.
    return ExtractedIntent(intent={"@context": value["@context"], **intents[0]}, others=others)


def type_matches(pattern: str, type_: str) -> bool:
    """Does an intent type match a policy pattern such as "schedule.*", "*" or an exact type?"""
    if pattern == "*":
        return True
    if pattern.endswith(".*"):
        return type_.startswith(pattern[:-1])
    return pattern == type_


def effective_type(type_: str, recognized: Iterable[str] = CORE_INTENT_TYPES) -> str:
    """The type a receiver should act as if it received; unrecognized types become info.share."""
    return type_ if any(type_matches(p, type_) for p in recognized) else "info.share"


def serialize_intent(intent: Mapping[str, Any]) -> bytes:
    """Serialize an intent exactly as it will be signed and sent (UTF-8, 2-space JSON).

    Gives the same bytes as the TypeScript library's serializeIntent.
    """
    return (json.dumps(intent, indent=2, ensure_ascii=False) + "\n").encode("utf-8")
