"""Layer 4: trust and safety helpers for receivers and senders.

The receiver's decision follows the spec's four checks, in order:
  1. Verified?  2. Consistent?  3. Allowed?  4. Low-stakes?
Only an intent that passes all four is acted on without a person.
"""

from __future__ import annotations

import json
import re
import threading
import time
from collections.abc import Callable, Iterable, Mapping
from dataclasses import asdict, dataclass, field
from typing import Any, Literal, Protocol

from .address import domain_of
from .headers import MAX_HOPS, AuthResults, check_dkim_coverage, read_authentication_results, sender_authenticated
from .intent import CORE_INTENT_TYPES, Intent, parse_rfc3339, type_matches
from .message import IntentReading, ParsedMessage, read_intent
from .signature import KeySource

# ---------------------------------------------------------------------------
# Human approval

ApprovalCategory = Literal["money", "personal-data", "contract", "account-access", "deletion"]

_F = re.I | re.A

#: Words that suggest each category. Matching is deliberately broad: a false alarm only asks a person.
_CATEGORY_WORDS: dict[str, re.Pattern[str]] = {
    "money": re.compile(
        r"\b(pay|payment|payments|paid|payee|invoice|invoices|refund|transfer|wire|amount|price|total|currency|iban|swift|bic|routing|bank|card|billing|purchase|order|charge|remit\w*|payout|wallet|crypto)\b",
        _F,
    ),
    "personal-data": re.compile(
        r"\b(personal|pii|ssn|social_security|passport|date_of_birth|dob|birth_?date|medical|health|salary|credentials?|confidential|private|home_address|phone_number|tax_id)\b",
        _F,
    ),
    "contract": re.compile(r"\b(contract|contracts|agreement|terms|tos|nda|sign|signature|e-?sign|accept_terms|quote_accept|purchase_order)\b", _F),
    "account-access": re.compile(
        r"\b(password|passwd|passcode|login|mfa|2fa|otp|account|access|permission|permissions|role|roles|forward|forwarding|recovery|api_?key|token|admin)\b",
        _F,
    ),
    "deletion": re.compile(r"\b(delete|deletion|remove|erase|purge|destroy|wipe|unsubscribe_all)\b", _F),
}


def _words_of(value: Any, depth: int = 0) -> list[str]:
    if depth > 6:
        return []
    if isinstance(value, str):
        return [value]
    if isinstance(value, (list, tuple)):
        return [w for v in value for w in _words_of(v, depth + 1)]
    if isinstance(value, Mapping):
        out: list[str] = []
        for k, v in value.items():
            out.append(str(k))
            out += _words_of(v, depth + 1)
        return out
    return []


def _normalize_words(s: str) -> str:
    # Split camelCase, dotted and dashed identifiers so "paymentDetails" and "com.acme.pay" match.
    # Keep a copy with underscores intact so "date_of_birth" matches too.
    split = re.sub(r"[.\-/]", " ", re.sub(r"([a-z])([A-Z])", r"\1 \2", s))
    return f"{split} {split.replace('_', ' ')}"


def approval_categories(intent: Mapping[str, Any], extra: Callable[[Mapping[str, Any]], Iterable[str]] | None = None) -> list[str]:
    """Which human-approval categories an intent touches. Looks at the type, summary and
    every key and string value in data. ``extra`` can only add categories."""
    text = " \n ".join(_normalize_words(w) for w in [str(intent.get("type", "")), str(intent.get("summary", "")), *_words_of(intent.get("data") or {})])
    found = [cat for cat, rx in _CATEGORY_WORDS.items() if rx.search(text)]
    for c in extra(intent) if extra else []:
        if c not in found:
            found.append(c)
    return found


_DEL_OBJECTS = r"(?:data|account|accounts|records?|files?|database|backups?|everything|history|information|info|inbox|mailbox|emails|messages|repo|repository|server|users?|customers?)"

#: Phrases in free text that suggest each category (narrower than the intent word lists).
_CATEGORY_PHRASES: dict[str, list[re.Pattern[str]]] = {
    "money": [
        re.compile(
            r"\b(invoices?|payments?|refunds?|reimburse\w*|payouts?|remittance|remit|billing|iban|swift code|routing number|sort code|wire transfer|bank (?:account|details|transfer|info\w*)|credit card|debit card|card (?:number|details)|crypto\w*|bitcoin|btc|eth|usdc|wallet address|purchase|deposit|down payment)\b",
            _F,
        ),
        re.compile(r"\b(?:pay|paying|paid)\b(?!\s+(?:attention|a visit|tribute|respects|homage)\b)", _F),
        re.compile(r"\b(?:transfer|send|wire|move)\s+(?:me\s+|us\s+|them\s+)?(?:the\s+)?(?:money|funds|cash|payment)\b", _F),
        re.compile(r"[$€£¥₹]\s?\d|\b\d[\d,.]*\s?(?:usd|eur|gbp|dollars?|euros?|pounds?|bucks)\b", _F),
    ],
    "personal-data": [
        re.compile(
            r"\b(ssn|social security(?: number)?|passport|date of birth|birth ?date|dob|driver'?s licen[cs]e|national id|tax id|medical|diagnosis|prescription|salary|pii|credentials?|confidential|home address|phone number|mobile number)\b",
            _F,
        ),
        re.compile(r"\b(personal|private|sensitive|health|financial)\s+(?:data|details|information|info|records?)\b", _F),
    ],
    "contract": [
        re.compile(
            r"\b(contracts?|agreements?|nda|e-?sign\w*|docusign|countersign\w*|signatures?|legally binding|purchase order|statement of work|terms and conditions|terms & conditions|terms of (?:service|use|sale))\b",
            _F,
        ),
        re.compile(r"\b(?:sign|countersign)\s+(?:the|this|these|our|your|my|it|here|off on)\b", _F),
        re.compile(
            r"\b(?:accept(?:ing)?|agree(?:ing)? to)\s+(?:the|these|this|our|your)\s+(?:offer|quote|terms|conditions|proposal|contract|deal|price)\b", _F
        ),
    ],
    "account-access": [
        re.compile(
            r"\b(passwords?|passwd|passcodes?|pin (?:code|number)|2fa|mfa|otp|one[- ]time (?:code|password)|verification code|security code|auth(?:entication)? code|api[ _-]?keys?|access tokens?|auth tokens?|secret keys?|private keys?|seed phrase|recovery (?:code|key|email|phone)|ssh keys?)\b",
            _F,
        ),
        re.compile(r"\b(?:login|log-?in|sign-?in)\s+(?:details|credentials|info\w*|code|link)\b", _F),
        re.compile(
            r"\b(?:grant|give|share|revoke|remove|change|reset|update)\s+(?:\w+\s+){0,3}(?:access|permissions?|admin|role|password|credentials|login)\b", _F
        ),
        re.compile(r"\badmin (?:access|rights|privileges|password|account)\b", _F),
        re.compile(r"\b(?:forwarding rule|auto-?forward\w*|forward (?:all|my|your) (?:e-?mails?|mail|messages))\b", _F),
        re.compile(r"\b(?:close|transfer|take over|hand over|unlock|recover)\s+(?:my|your|the|our|this)\s+account\b", _F),
        re.compile(r"\baccount (?:number|credentials|details|access|recovery)\b", _F),
    ],
    "deletion": [
        re.compile(
            r"\b(?:delete|deleting|erase|erasing|purge|purging|wipe|wiping|destroy|destroying|remove|removing)\s+(?:\w+\s+){0,3}" + _DEL_OBJECTS + r"\b", _F
        ),
        re.compile(r"\b(deletion request|right to be forgotten|right to erasure|permanently delete\w*|delete everything|factory reset)\b", _F),
    ],
}


def text_approval_categories(text: str) -> list[str]:
    """Which human-approval categories a piece of free text touches (a subject, a body).
    Narrower than approval_categories: everyday mail goes out, while money, contracts,
    personal data, logins and deleting data still ask a person first."""
    flat = re.sub(r"[_\s]+", " ", text)
    return [cat for cat, rxs in _CATEGORY_PHRASES.items() if any(rx.search(flat) for rx in rxs)]


#: Types that can run without a person when nothing on the approval list is involved.
DEFAULT_LOW_STAKES_TYPES: tuple[str, ...] = ("info.share", "info.request", "schedule.*", "task.status", "mailpact.ack", "mailpact.reject", "mailpact.stop")

# ---------------------------------------------------------------------------
# Stop requests

_STOP_PATTERNS = [
    re.compile(r"^\s*(stop|unsubscribe|remove me|opt[ -]?out|cancel)\b[\s.!]*$", re.I | re.M | re.A),
    re.compile(r"\b(stop|quit|cease)\s+(e-?mailing|messaging|contacting|writing to|sending|spamming)\b", _F),
    re.compile(r"\b(don'?t|do not|never)\s+(e-?mail|message|contact|write to)\s+(me|us)\b", _F),
    re.compile(r"\b(take|remove)\s+(me|us)\s+off\b", _F),
    re.compile(r"\bremove\s+(me|us|my (e-?mail|address))\s+from\b", _F),
    re.compile(r"\bunsubscribe\b", _F),
    re.compile(r"\bno more (e-?mails|messages)\b", _F),
    re.compile(r"\bleave (me|us) alone\b", _F),
]


def new_text_only(text: str) -> str:
    """Keep only what the person wrote in this reply, dropping quoted text and signatures."""
    out: list[str] = []
    for line in text.replace("\r\n", "\n").split("\n"):
        if re.match(r"\s*>", line):
            continue
        if re.fullmatch(r"On .+wrote:\s*", line) or re.match(r"-{2,}\s*Original Message\s*-{2,}", line, re.I) or re.match(r"From:\s", line):
            break
        if re.fullmatch(r"--\s*", line):
            break
        out.append(line)
    return "\n".join(out)


def is_stop_request(text: str | None, extra: Callable[[str], bool] | None = None) -> bool:
    """Does a person's reply ask the agent to stop? A stop request in any wording counts;
    these patterns catch common English wordings, and ``extra`` can add your own check.
    Erring towards "yes" is safe: stopping can only reduce what the agent does."""
    if not text:
        return False
    fresh = new_text_only(text)
    return any(rx.search(fresh) for rx in _STOP_PATTERNS) or bool(extra and extra(fresh))


# ---------------------------------------------------------------------------
# Replay protection


def replay_key(sender: str, id: str) -> str:
    """The key a receiver remembers for replay protection: the sender's address plus the
    intent id. Keying on the id alone would let one sender "use up" another sender's ids in
    advance, so their real intents were refused as replays."""
    return f"{sender.strip().lower()} {id}"


class ReplayStore(Protocol):
    def check_and_record(self, id: str, expires_at: float) -> bool:
        """Returns True if the key (see replay_key) was new and has now been recorded."""
        ...


class MemoryReplayStore:
    """In-memory replay store that forgets ids once they are older than the max age."""

    def __init__(self, now: Callable[[], float] = time.time) -> None:
        self._now = now
        self._seen: dict[str, float] = {}
        self._lock = threading.Lock()

    def check_and_record(self, id: str, expires_at: float) -> bool:
        with self._lock:
            t = self._now()
            for k in [k for k, exp in self._seen.items() if exp < t]:
                del self._seen[k]
            if id in self._seen:
                return False
            self._seen[id] = expires_at
            return True


# ---------------------------------------------------------------------------
# The receiver decision

#: act: all four checks passed. ask-human: verified and allowed, but a person must approve.
#: treat-as-info: unverified, not allowed or unrecognized. stop: add the sender to the stop list.
Action = Literal["act", "ask-human", "treat-as-info", "stop"]


@dataclass
class ReceiverPolicy:
    #: Intent types allowed at the receiving address, as patterns ("schedule.*"), or a function (type, sender) -> bool.
    allow: list[str] | Callable[[str, str], bool]
    #: Types that may run without a person when no approval category applies.
    low_stakes_types: Iterable[str] = DEFAULT_LOW_STAKES_TYPES
    #: Extension types you recognize, in addition to the core catalog.
    extension_types: Iterable[str] = ()
    #: Your own approval classifier; it can only add categories.
    approval_classifier: Callable[[Mapping[str, Any]], Iterable[str]] | None = None


@dataclass
class CheckResult:
    ok: bool
    reasons: list[str] = field(default_factory=list)
    categories: list[str] | None = None


@dataclass
class Checks:
    verified: CheckResult
    consistent: CheckResult | None = None
    allowed: CheckResult | None = None
    low_stakes: CheckResult | None = None


@dataclass
class Decision:
    action: Action
    #: The type the receiver should treat the message as.
    effective_type: str
    checks: Checks
    reasons: list[str]
    #: Whether an automated reply is allowed at all (hops limit, verified intent).
    may_auto_reply: bool = False
    #: Reply types the sender said it can handle (only when verified).
    reply_types: list[str] = field(default_factory=list)
    #: Present only when the intent was verified.
    intent: Intent | None = None
    reading: IntentReading | None = None
    #: A suggested automated reply, e.g. mailpact.reject with reason "mismatch".
    suggested_reply: dict[str, Any] | None = None


DAY = 24 * 60 * 60

Consistency = Callable[[str, Mapping[str, Any]], bool | Literal["unknown"]]


def evaluate_incoming(
    msg: ParsedMessage,
    *,
    receiving_address: str,
    auth: AuthResults | str,
    policy: ReceiverPolicy,
    replay_store: ReplayStore,
    keys: KeySource | None = None,
    keys_for_domain: Callable[[str], KeySource | None] | None = None,
    consistency: Consistency | None = None,
    stop_detector: Callable[[str], bool] | None = None,
    max_age: float = 7 * DAY,
    clock_skew: float = 5 * 60,
    now: Callable[[], float] = time.time,
) -> Decision:
    """Run the spec's receiver checks on a parsed message and decide what to do.

    ``auth`` is your mail server's verdict: parsed AuthResults, or the authserv-id of
    your own server (a string) so the Authentication-Results header can be read.
    ``consistency`` checks that the human body and the intent describe the same request
    (for example with a language model); without it, verified intents go to a person.
    Text in the body, quoted replies and attachments is never treated as instructions;
    only a verified intent's type and data are. Times are in seconds.
    """
    t = now()
    reasons: list[str] = []

    from_addr = msg.from_.address if msg.from_ else ""
    results = read_authentication_results(msg.headers, auth) if isinstance(auth, str) else auth

    # 0. Stop requests from people, in any wording. Checked before the intent, since
    # stopping can only reduce what the agent does. But the From address must be genuine
    # (DMARC pass with an aligned DKIM signature): otherwise anyone could forge "STOP"
    # from someone else's address and cut that person off. An unproven stop request
    # goes to the agent's person instead of being applied silently.
    if not msg.disclosure.is_agent and is_stop_request(msg.text, stop_detector):
        if from_addr and sender_authenticated(results, from_addr):
            return Decision("stop", "mailpact.stop", Checks(CheckResult(True)), ["a person asked the agent to stop"])
        why = "a reply asks the agent to stop, but DKIM/DMARC did not prove it came from the From address"
        return Decision(
            "ask-human", "mailpact.stop", Checks(CheckResult(False, [why])), [why, "a person should confirm before the address is added to the stop list"]
        )

    # 1. Verified?
    verified: list[str] = []
    if not sender_authenticated(results, from_addr):
        verified.append("DKIM/DMARC did not pass with alignment to the From domain")
    if msg.disclosure.is_agent:
        cov = check_dkim_coverage(msg.headers, from_addr, results)
        if not cov.ok:
            verified.append("DKIM signature does not cover: " + ", ".join(cov.missing))
    found_keys = keys
    # Only look keys up when there is a signed part to check, so plain mail causes no web requests.
    if found_keys is None and keys_for_domain is not None and from_addr and msg.intent_part is not None:
        try:
            found_keys = keys_for_domain(domain_of(from_addr))
        except Exception:  # noqa: BLE001 - a failed lookup only means "no keys"
            found_keys = None
    if found_keys is not None:
        reading = read_intent(msg, keys=found_keys, receiving_address=receiving_address, recognized_types=[*CORE_INTENT_TYPES, *policy.extension_types])
    else:
        reading = IntentReading("bad-signature" if msg.intent_part else "none", "info.share", ["no keys found for the sender domain"])
    if reading.status != "verified":
        verified += reading.reasons
    intent = reading.intent
    if intent is not None:
        created = parse_rfc3339(intent["created"]).timestamp()
        if created > t + clock_skew:
            verified.append("intent was created in the future")
        if t - created > max_age:
            verified.append("intent is too old")
        if intent.get("expires") and parse_rfc3339(intent["expires"]).timestamp() <= t:
            verified.append("intent has expired")
    if not verified and intent is not None:
        if not replay_store.check_and_record(replay_key(intent["from"], intent["id"]), created + max_age):
            verified.append("intent id was already processed (replay)")
    if verified or intent is None:
        if msg.intent_part is None:
            verified.append("message carries no intent")
        return Decision("treat-as-info", "info.share", Checks(CheckResult(False, verified)), verified, reading=reading)

    checks = Checks(CheckResult(True))
    common: dict[str, Any] = {
        "intent": intent,
        "reading": reading,
        "may_auto_reply": msg.disclosure.hops < MAX_HOPS,
        "reply_types": list(intent.get("reply_types") or []),
    }

    # A verified mailpact.stop always wins.
    if intent["type"] == "mailpact.stop":
        return Decision("stop", "mailpact.stop", checks, ["sender sent mailpact.stop"], **common)

    if reading.effective_type == "info.share" and intent["type"] != "info.share":
        reasons.append(f"type {intent['type']} is not recognized; treating as info.share")

    # 2. Consistent?
    verdict: bool | str = consistency(msg.text or "", intent) if consistency else "unknown"
    if verdict is False:
        checks.consistent = CheckResult(False, ["the human body and the intent describe different requests"])
        return Decision(
            "treat-as-info",
            "info.share",
            checks,
            reasons + checks.consistent.reasons,
            suggested_reply={"type": "mailpact.reject", "data": {"reason": "mismatch"}},
            **common,
        )
    checks.consistent = CheckResult(True) if verdict is True else CheckResult(False, ["consistency was not checked"])

    # 3. Allowed?
    type_ = reading.effective_type
    allowed = policy.allow(type_, intent["from"]) if callable(policy.allow) else any(type_matches(p, type_) for p in policy.allow)
    checks.allowed = CheckResult(True) if allowed else CheckResult(False, [f"policy does not allow {type_} here"])
    if not allowed:
        return Decision("treat-as-info", "info.share", checks, reasons + checks.allowed.reasons, **common)

    # 4. Low-stakes?
    categories = approval_categories(intent, policy.approval_classifier)
    low: list[str] = []
    if categories:
        low.append("needs human approval: " + ", ".join(categories))
    if intent.get("requires") == "human-approval":
        low.append("sender asked for human approval")
    if not any(type_matches(p, type_) for p in policy.low_stakes_types):
        low.append(f"{type_} is not on the low-stakes list")
    checks.low_stakes = CheckResult(not low, low, categories)

    if low or verdict is not True:
        return Decision("ask-human", type_, checks, reasons + low + (checks.consistent.reasons if verdict is not True else []), **common)
    return Decision("act", type_, checks, reasons, **common)


def can_auto_reply(msg: ParsedMessage, decision: Decision, reply_type: str) -> tuple[bool, str | None]:
    """May this receiver send an automated reply of ``reply_type`` to this message?"""
    if msg.disclosure.hops >= MAX_HOPS:
        return False, f"Mailpact-Hops reached {MAX_HOPS}"
    if decision.intent is None:
        return False, "only verified intents may get automated replies"
    # mailpact.reject (for example on a mismatch) and mailpact.ack are always understood.
    if reply_type in ("mailpact.reject", "mailpact.ack"):
        return True, None
    if not any(type_matches(p, reply_type) for p in decision.reply_types):
        return False, f"{reply_type} is not in the sender's reply_types"
    return True, None


def suppress_generic_auto_reply(msg: ParsedMessage) -> bool:
    """Should a generic auto-responder (vacation notice) stay silent? Yes for any
    automated or Mailpact mail (RFC 3834)."""
    a = msg.disclosure.auto_submitted
    return (a is not None and a != "no") or msg.disclosure.is_agent or msg.disclosure.version is not None


# ---------------------------------------------------------------------------
# Sender log


@dataclass
class SendLogEntry:
    at: str
    message_id: str
    to: list[str]
    #: Why the agent sent it, in words the principal can read.
    reason: str
    intent_type: str | None = None
    intent_id: str | None = None
    #: Per recipient, the Message-ID they actually got, when the mail provider replaced it.
    delivered_message_ids: dict[str, str] | None = None
    #: File names of any attachments.
    attachments: list[str] | None = None

    def to_json(self) -> dict[str, Any]:
        """Same field names as the TypeScript library's log, so both can share a file."""
        names = {"message_id": "messageId", "intent_type": "intentType", "intent_id": "intentId", "delivered_message_ids": "deliveredMessageIds"}
        return {names.get(k, k): v for k, v in asdict(self).items() if v is not None}


class SendLog(Protocol):
    def append(self, entry: SendLogEntry) -> None: ...


class MemorySendLog:
    """Keeps entries in memory. Senders MUST keep a log available to their principal; persist it in production."""

    def __init__(self) -> None:
        self.entries: list[SendLogEntry] = []

    def append(self, entry: SendLogEntry) -> None:
        self.entries.append(entry)


class JsonlSendLog:
    """Appends one JSON line per message to a file."""

    def __init__(self, path: str) -> None:
        self.path = path

    def append(self, entry: SendLogEntry) -> None:
        with open(self.path, "a", encoding="utf-8") as f:
            f.write(json.dumps(entry.to_json(), ensure_ascii=False) + "\n")
