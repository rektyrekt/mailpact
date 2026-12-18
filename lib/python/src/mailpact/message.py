"""Build and read whole Mailpact messages."""

from __future__ import annotations

import hashlib
import json
import re
import uuid
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, Literal

from .address import Address, AddressInput, domain_of, format_address_list, parse_address_list, same_address, to_address
from .headers import MAX_HOPS, Disclosure, dkim_headers_to_sign, encode_agent_attribution, read_disclosure
from .intent import MAILPACT_VERSION, Intent, effective_type, extract_intent, serialize_intent, validate_intent
from .mime import (
    Header,
    MimePart,
    OutPart,
    decode_encoded_words,
    encode_base64_lines,
    encode_text_body,
    encode_words_if_needed,
    fold_opaque,
    get_header,
    parse_entity,
    parse_headers,
    parse_param_header,
    part_text,
    serialize_part,
    split_header_body,
    to_binary_string,
    walk_parts,
)
from .signature import KeySource, SignatureResult, SigningKey, sign_intent, verify_intent_signature


@dataclass
class Attachment:
    #: Full media type with parameters, e.g. "text/calendar; method=REQUEST".
    content_type: str
    content: bytes | str
    filename: str | None = None
    #: "attachment" (default) or "inline".
    disposition: Literal["attachment", "inline"] = "attachment"


@dataclass
class ListUnsubscribe:
    #: An address or a mailto: URI.
    mailto: str | None = None
    https: str | None = None
    #: Adds List-Unsubscribe-Post (RFC 8058); needs https.
    one_click: bool = False


@dataclass
class ComposedMessage:
    #: The full RFC 5322 message with CRLF line endings.
    raw: str
    message_id: str
    #: Header names your DKIM signer must cover (h= tag).
    dkim_headers: list[str]
    #: Exact bytes of the intent part, as signed.
    intent_bytes: bytes | None = None

    def as_bytes(self) -> bytes:
        return self.raw.encode("utf-8")


def _default_disclosure_line(agent_of: list[Address]) -> str:
    who = ", ".join(f"{a.name} ({a.address})" if a.name else a.address for a in agent_of)
    return f"-- Sent by an AI agent on behalf of {who}.\n   Reply STOP to stop messages from this agent."


def _escape_html(s: str) -> str:
    return s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace('"', "&quot;")


_ATTR_CHAR = re.compile(r"[A-Za-z0-9!#$&+.^_`|~-]")


def filename_param(name: str) -> str:
    """The filename parameter of Content-Disposition. Plain ASCII names are quoted;
    other names use RFC 2231 (filename*=UTF-8''...) plus an ASCII fallback."""
    clean = re.sub(r"[\x00-\x1f\x7f]", "_", name)
    ascii_name = re.sub(r'["\\]', "_", clean)
    if re.fullmatch(r"[\x20-\x7e]*", ascii_name):
        return f'filename="{ascii_name}"'
    fallback = re.sub(r"[^\x20-\x7e]", "_", ascii_name)
    encoded = "".join(chr(b) if _ATTR_CHAR.fullmatch(chr(b)) else f"%{b:02X}" for b in clean.encode("utf-8"))
    if len(encoded) <= 60:
        return f"filename=\"{fallback}\"; filename*=UTF-8''{encoded}"
    # Long names are split into numbered pieces (RFC 2231 section 3), so header lines stay short.
    pieces: list[str] = []
    i = 0
    while i < len(encoded):
        end = min(i + 60, len(encoded))
        # Never split a %XX escape.
        if encoded[end - 1] == "%":
            end -= 1
        elif encoded[end - 2] == "%":
            end -= 2
        pieces.append(encoded[i:end])
        i = end
    return "; ".join([f'filename="{fallback}"'] + [f"filename*{n}*={'UTF-8' + chr(39) * 2 if n == 0 else ''}{p}" for n, p in enumerate(pieces)])


def _param_filename(params: Mapping[str, str], base: str) -> str | None:
    """The file name from Content-Disposition / Content-Type parameters, RFC 2231 forms included."""

    def decode(v: str) -> str | None:
        m = re.fullmatch(r"([^']*)'[^']*'(.*)", v, re.S)
        charset = (m.group(1) or "utf-8") if m else "utf-8"
        text = m.group(2) if m else v
        raw = re.sub(r"%([0-9A-Fa-f]{2})", lambda x: chr(int(x.group(1), 16)), text)
        try:
            return raw.encode("latin-1").decode(charset.lower(), errors="replace")
        except (LookupError, UnicodeEncodeError):
            return None

    if f"{base}*" in params:
        return decode(params[f"{base}*"])
    if f"{base}*0*" in params or f"{base}*0" in params:
        joined = ""
        encoded = False
        for n in range(100):
            enc = params.get(f"{base}*{n}*")
            plain = params.get(f"{base}*{n}")
            if enc is None and plain is None:
                break
            if enc is not None:
                encoded = True
            # Only encoded pieces are %-escaped; plain pieces are escaped here so one decode handles both.
            joined += enc if enc is not None else plain.replace("%", "%25")  # type: ignore[union-attr]
        return decode(joined) if encoded else decode("utf-8''" + joined)
    return params.get(base)


_DAYS = ("Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun")
_MONTHS = ("Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec")


def _rfc5322_date(d: datetime) -> str:
    if d.tzinfo is None:
        d = d.replace(tzinfo=timezone.utc)
    d = d.astimezone(timezone.utc)
    return f"{_DAYS[d.weekday()]}, {d.day:02d} {_MONTHS[d.month - 1]} {d.year} {d.hour:02d}:{d.minute:02d}:{d.second:02d} +0000"


def _new_boundary(tag: str, message_id: str) -> str:
    """Boundaries derive from the Message-ID, so the same input always gives the same output."""
    return f"mp-{tag}-{hashlib.sha256(message_id.encode('utf-8')).hexdigest()[:16]}"


def _text_part(content_type: str, text: str) -> OutPart:
    encoding, body = encode_text_body(text)
    headers = [("Content-Type", f"{content_type}; charset=utf-8")]
    if encoding != "7bit":
        headers.append(("Content-Transfer-Encoding", encoding))
    return OutPart(headers, body)


def compose_message(
    *,
    from_: AddressInput,
    to: Sequence[AddressInput],
    subject: str,
    agent_of: Sequence[AddressInput],
    autonomy: str,
    text: str,
    cc: Sequence[AddressInput] = (),
    agent_attribution: Any = None,
    html: str | None = None,
    disclosure_line: bool | str = True,
    intent: Mapping[str, Any] | None = None,
    signing_key: SigningKey | None = None,
    allow_unsigned: bool = False,
    hops: int | None = None,
    auto_submitted: str | None = None,
    ai_processing_preference: str | None = None,
    list_unsubscribe: ListUnsubscribe | None = None,
    attachments: Sequence[Attachment] = (),
    date: datetime | None = None,
    message_id: str | None = None,
    in_reply_to: str | None = None,
    references: Sequence[str] = (),
    extra_headers: Sequence[tuple[str, str]] = (),
) -> ComposedMessage:
    """Build a complete Mailpact message. Signs the intent when one is given.

    ``agent_of`` names the responsible humans (required). ``disclosure_line`` True
    adds the standard line to the body, a string replaces it, False adds none.
    An ``intent`` needs ``signing_key`` unless ``allow_unsigned`` (tests and demos only).
    """
    frm = to_address(from_)
    to_list = [to_address(a) for a in to]
    cc_list = [to_address(a) for a in cc]
    agents = [to_address(a) for a in agent_of]
    if not agents:
        raise ValueError("agent_of must name at least one responsible human")
    if hops is not None and (not isinstance(hops, int) or isinstance(hops, bool) or hops < 0):
        raise ValueError("hops must be a whole number")
    for name, value in extra_headers:
        if re.search(r"[\r\n]", name + value) or not re.fullmatch(r"[!-9;-~]+", name):
            raise ValueError(f"extra header {name!r} must be one line with a valid name")

    intent_bytes: bytes | None = None
    signature: str | None = None
    if intent is not None:
        v = validate_intent(intent)
        if not v.ok:
            raise ValueError("Invalid intent: " + "; ".join(v.errors))
        if not same_address(intent["from"], frm.address):
            raise ValueError("intent.from must match the From address")
        recipients = [a.address for a in to_list + cc_list]
        for r in intent["to"]:
            if not any(same_address(x, r) for x in recipients):
                raise ValueError(f"intent.to lists {r}, who is not a recipient")
        intent_bytes = serialize_intent(intent)
        if signing_key is not None:
            signature = sign_intent(intent_bytes, signing_key)
        elif not allow_unsigned:
            raise ValueError("Mailpact-Structured messages must be signed: pass signing_key")

    when = date or datetime.now(timezone.utc)
    mid = message_id or f"<{uuid.uuid4()}@{domain_of(frm.address) or 'localhost'}>"
    auto = auto_submitted or ("auto-replied" if (hops or 0) > 0 else "auto-generated")

    headers: list[tuple[str, str]] = [("From", format_address_list([frm])), ("To", format_address_list(list(to_list)))]
    if cc_list:
        headers.append(("Cc", format_address_list(list(cc_list))))
    headers += [("Subject", encode_words_if_needed(subject)), ("Date", _rfc5322_date(when)), ("Message-ID", mid)]
    if in_reply_to:
        headers.append(("In-Reply-To", in_reply_to))
    if references:
        headers.append(("References", " ".join(references)))
    headers.append(("Agent-of", format_address_list(list(agents))))
    if agent_attribution is not None:
        headers.append(("Agent-attribution", fold_opaque("Agent-attribution", encode_agent_attribution(agent_attribution))))
    headers += [("Mailpact-Version", MAILPACT_VERSION), ("Mailpact-Autonomy", autonomy)]
    if hops is not None:
        headers.append(("Mailpact-Hops", str(hops)))
    headers.append(("Auto-Submitted", auto))
    if ai_processing_preference:
        headers.append(("AI-Processing-Preference", ai_processing_preference))
    if signature:
        headers.append(("Mailpact-Signature", fold_opaque("Mailpact-Signature", signature)))
    if list_unsubscribe:
        mailto = list_unsubscribe.mailto
        if mailto and not mailto.lower().startswith("mailto:"):
            mailto = f"mailto:{mailto}"  # RFC 2369 wants a URI
        targets = [f"<{t}>" for t in (mailto, list_unsubscribe.https) if t]
        if targets:
            headers.append(("List-Unsubscribe", ", ".join(targets)))
        if list_unsubscribe.one_click and list_unsubscribe.https:
            headers.append(("List-Unsubscribe-Post", "List-Unsubscribe=One-Click"))
    headers += list(extra_headers)
    headers.append(("MIME-Version", "1.0"))

    # Human body, with the disclosure line.
    line = "" if disclosure_line is False else disclosure_line if isinstance(disclosure_line, str) else _default_disclosure_line(agents)
    body_text = f"{text.rstrip()}\n\n{line}\n" if line else text
    alternatives = [_text_part("text/plain", body_text)]
    if html is not None:
        if line:
            note = re.sub(r"\n\s*", "<br>", _escape_html(re.sub(r"^--\s*", "", line)))
            html = f'{html}\n<p style="color:#666;font-size:small">{note}</p>'
        alternatives.append(_text_part("text/html", html))
    if intent_bytes is not None:
        # base64 keeps the signed bytes exact through any relay that rewrites line endings.
        alternatives.append(
            OutPart(
                [
                    ("Content-Type", "application/ld+json; charset=utf-8"),
                    ("Content-Purpose", "Machine-readable"),
                    ("Content-Transfer-Encoding", "base64"),
                ],
                encode_base64_lines(intent_bytes),
            )
        )

    if len(alternatives) == 1:
        body = alternatives[0]
    else:
        b = _new_boundary("alt", mid)
        body = OutPart([("Content-Type", f'multipart/alternative; boundary="{b}"')], children=alternatives, boundary=b)
    if attachments:
        b = _new_boundary("mix", mid)
        parts: list[OutPart] = [body]
        for a in attachments:
            data = a.content.encode("utf-8") if isinstance(a.content, str) else bytes(a.content)
            if re.search(r"[\r\n]", a.content_type):
                raise ValueError("attachment content_type must be one line")
            disp = f"{a.disposition}; {filename_param(a.filename)}" if a.filename else a.disposition
            parts.append(
                OutPart([("Content-Type", a.content_type), ("Content-Disposition", disp), ("Content-Transfer-Encoding", "base64")], encode_base64_lines(data))
            )
        body = OutPart([("Content-Type", f'multipart/mixed; boundary="{b}"')], children=parts, boundary=b)

    top = OutPart(headers + body.headers, body.body, body.children, body.boundary)
    raw = serialize_part(top)
    parsed = parse_headers(split_header_body(raw)[0])
    return ComposedMessage(raw=raw, message_id=mid, dkim_headers=dkim_headers_to_sign(parsed), intent_bytes=intent_bytes)


# ---------------------------------------------------------------------------
# Parsing

ConformanceLevel = Literal["none", "disclose", "structured"]


@dataclass
class IntentPart:
    #: Exact bytes after transfer decoding: what the signature covers.
    data: bytes
    content_type: str
    #: True when the part sits in a multipart/alternative next to a human body.
    in_alternative: bool


@dataclass
class ParsedAttachment:
    content_type: str
    data: bytes
    filename: str | None = None


@dataclass
class ParsedMessage:
    headers: list[Header]
    from_: Address | None
    to: list[Address]
    cc: list[Address]
    subject: str | None
    date: str | None
    message_id: str | None
    in_reply_to: str | None
    references: list[str]
    disclosure: Disclosure
    #: Plain-text human body (first text/plain that is not an attachment).
    text: str | None
    html: str | None
    #: The application/ld+json part marked Content-Purpose: Machine-readable. Not parsed yet.
    intent_part: IntentPart | None
    attachments: list[ParsedAttachment]
    #: Highest Mailpact level the message claims (before any verification).
    conformance: ConformanceLevel
    problems: list[str]
    mime: MimePart


def _is_attachment(p: MimePart) -> bool:
    return parse_param_header(get_header(p.headers, "Content-Disposition"))[0] == "attachment"


def _decode_header(v: str | None) -> str | None:
    return None if v is None else decode_encoded_words(v)


def parse_message(raw: str | bytes) -> ParsedMessage:
    """Parse a raw message. Pass bytes when you have them."""
    mime = parse_entity(to_binary_string(raw))
    headers = mime.headers
    disclosure = read_disclosure(headers)
    problems = list(disclosure.problems)

    from_list = parse_address_list(_decode_header(get_header(headers, "From")))
    if len(from_list) != 1:
        problems.append("From must hold exactly one address")

    text: str | None = None
    html: str | None = None
    intent_part: IntentPart | None = None
    attachments: list[ParsedAttachment] = []
    intent_parts = 0
    for part, parent in walk_parts(mime):
        if part.children:
            continue
        purpose = (get_header(part.headers, "Content-Purpose") or "").strip().lower()
        if part.content_type == "application/ld+json" and purpose == "machine-readable":
            intent_parts += 1
            if intent_part is None:
                intent_part = IntentPart(part.body, part.content_type, parent is not None and parent.content_type == "multipart/alternative")
            continue
        if not _is_attachment(part) and part.content_type == "text/plain" and text is None:
            text = part_text(part)
            continue
        if not _is_attachment(part) and part.content_type == "text/html" and html is None:
            html = part_text(part)
            continue
        _, disp_params = parse_param_header(get_header(part.headers, "Content-Disposition"))
        filename = _param_filename(disp_params, "filename") or _param_filename(part.params, "name")
        attachments.append(ParsedAttachment(part.content_type, part.body, decode_encoded_words(filename) if filename else None))
    if intent_parts > 1:
        problems.append("More than one machine-readable part; only the first is used")
    if intent_part and not intent_part.in_alternative:
        problems.append("The intent part should sit in a multipart/alternative next to the human body")

    conformance: ConformanceLevel = "none"
    if disclosure.is_agent and disclosure.version is not None:
        conformance = "disclose"
    if conformance == "disclose" and intent_part and disclosure.signature:
        conformance = "structured"

    subject = get_header(headers, "Subject")
    mid = get_header(headers, "Message-ID")
    irt = get_header(headers, "In-Reply-To")
    return ParsedMessage(
        headers=headers,
        from_=from_list[0] if from_list else None,
        to=parse_address_list(_decode_header(get_header(headers, "To"))),
        cc=parse_address_list(_decode_header(get_header(headers, "Cc"))),
        subject=decode_encoded_words(subject) if subject is not None else None,
        date=get_header(headers, "Date"),
        message_id=mid.strip() if mid is not None else None,
        in_reply_to=irt.strip() if irt is not None else None,
        references=re.findall(r"<[^>]+>", get_header(headers, "References") or ""),
        disclosure=disclosure,
        text=text,
        html=html,
        intent_part=intent_part,
        attachments=attachments,
        conformance=conformance,
        problems=problems,
        mime=mime,
    )


# ---------------------------------------------------------------------------
# Reading the intent safely

IntentStatus = Literal["verified", "none", "unsigned", "bad-signature", "malformed", "mismatch"]


@dataclass
class IntentReading:
    """status: verified (safe to consider acting on), none (no intent part), unsigned,
    bad-signature, malformed (signature fine, JSON not a valid Intent) or mismatch
    (from/to don't match this message and receiver: possible replay)."""

    status: IntentStatus
    #: What to treat the message as: the intent type when verified, otherwise info.share.
    effective_type: str
    reasons: list[str] = field(default_factory=list)
    #: Only set when status is "verified".
    intent: Intent | None = None
    #: Other JSON-LD nodes beside the intent (e.g. a schema.org Event). Only when verified.
    others: list[Any] | None = None
    signature: SignatureResult | None = None


def read_intent(msg: ParsedMessage, *, keys: KeySource, receiving_address: str, recognized_types: Iterable[str] | None = None) -> IntentReading:
    """Verify, then parse, the intent part (spec Layer 4: verify exact bytes before parsing).
    Anything that is not fully verified comes back as info.share with no intent object."""

    def downgrade(status: IntentStatus, reasons: list[str], sig: SignatureResult | None = None) -> IntentReading:
        return IntentReading(status, "info.share", reasons, signature=sig)

    if msg.intent_part is None:
        return downgrade("none", ["no machine-readable part"])
    if not msg.disclosure.signature:
        return downgrade("unsigned", ["no Mailpact-Signature header"])
    sig = verify_intent_signature(msg.disclosure.signature, msg.intent_part.data, keys)
    if sig.status != "valid":
        return downgrade("bad-signature", [f"signature {sig.status}" + (f": {sig.error}" if sig.error else "")], sig)
    try:
        value = json.loads(msg.intent_part.data.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        return downgrade("malformed", ["intent part is not UTF-8 JSON"], sig)
    extracted = extract_intent(value)
    if extracted.error:
        return downgrade("malformed", [extracted.error], sig)
    v = validate_intent(extracted.intent)
    if not v.ok:
        return downgrade("malformed", v.errors, sig)
    intent = dict(extracted.intent)
    reasons: list[str] = []
    if msg.from_ is None or not same_address(intent["from"], msg.from_.address):
        reasons.append("intent.from does not match the From address")
    if not any(same_address(t, receiving_address) for t in intent["to"]):
        reasons.append("intent.to does not include the receiving address")
    if reasons:
        return downgrade("mismatch", reasons, sig)
    recognized = list(recognized_types) if recognized_types is not None else None
    eff = effective_type(intent["type"]) if recognized is None else effective_type(intent["type"], recognized)
    return IntentReading("verified", eff, [], intent=intent, others=extracted.others, signature=sig)


def inspect_unverified_intent(msg: ParsedMessage) -> Any:
    """For debugging and display only: parse the intent JSON WITHOUT verifying it. Never act on this."""
    if msg.intent_part is None:
        return None
    try:
        return json.loads(msg.intent_part.data.decode("utf-8", errors="replace"))
    except ValueError:
        return None


# ---------------------------------------------------------------------------
# Replies


def compose_reply(incoming: ParsedMessage, *, subject: str | None = None, to: Sequence[AddressInput] | None = None, **options: Any) -> ComposedMessage:
    """Compose an automated reply: sets Mailpact-Hops to the incoming value plus one,
    Auto-Submitted: auto-replied, In-Reply-To and References. Other keyword
    arguments are those of compose_message. Raises if the hop count reached the limit."""
    for k in ("hops", "auto_submitted", "in_reply_to", "references"):
        if k in options:
            raise TypeError(f"compose_reply sets {k} itself")
    if incoming.disclosure.hops >= MAX_HOPS:
        raise ValueError(f"Mailpact-Hops reached {MAX_HOPS}; automated replies are not allowed")
    recipients = list(to) if to is not None else ([incoming.from_] if incoming.from_ else [])
    if not recipients:
        raise ValueError("The incoming message has no From address to reply to")
    subj = incoming.subject or ""
    new_subject = subject if subject is not None else (subj if re.match(r"re:", subj, re.I) else f"Re: {subj}")
    refs = list(incoming.references)
    if incoming.message_id:
        refs.append(incoming.message_id)
    return compose_message(
        to=recipients,
        subject=new_subject,
        hops=incoming.disclosure.hops + 1,
        auto_submitted="auto-replied",
        in_reply_to=incoming.message_id,
        references=refs,
        **options,
    )
