"""Small MIME helpers: just enough of RFC 5322, RFC 2045-2047 and RFC 2046 to
build and read Mailpact messages.

Internally a raw message is handled as a "binary string" (one character per
byte, latin-1), so the exact bytes of every body part survive parsing. That
matters because the Mailpact intent signature covers exact bytes.
"""

from __future__ import annotations

import base64
import binascii
import codecs
import re
from collections.abc import Iterator
from dataclasses import dataclass, field

CRLF = "\r\n"


@dataclass
class Header:
    """One header field. ``value`` is unfolded but not RFC 2047 decoded."""

    name: str
    value: str


@dataclass
class MimePart:
    headers: list[Header]
    #: Lower-cased media type, e.g. "multipart/alternative".
    content_type: str
    #: Lower-cased Content-Type parameter names.
    params: dict[str, str]
    #: Lower-cased Content-Transfer-Encoding, default "7bit".
    transfer_encoding: str
    #: Body bytes after transfer decoding. Empty for multipart containers.
    body: bytes = b""
    children: list[MimePart] = field(default_factory=list)


# ---------------------------------------------------------------------------
# Bytes and strings


def to_binary_string(data: str | bytes | bytearray | memoryview) -> str:
    """One character per byte. A str is taken as UTF-8 text and encoded first."""
    if isinstance(data, str):
        return data.encode("utf-8").decode("latin-1")
    return bytes(data).decode("latin-1")


def binary_to_bytes(s: str) -> bytes:
    return s.encode("latin-1")


def decode_charset(data: bytes, charset: str | None = "utf-8") -> str:
    name = (charset or "utf-8").strip().lower()
    try:
        codecs.lookup(name)
    except LookupError:
        name = "utf-8"
    return data.decode(name, errors="replace")


# ---------------------------------------------------------------------------
# Header section


def split_header_body(raw: str) -> tuple[str, str]:
    """Split a raw entity into header text and body text at the first blank line."""
    if raw.startswith("\r\n"):
        return "", raw[2:]
    if raw.startswith("\n"):
        return "", raw[1:]
    m = re.search(r"\r?\n\r?\n", raw)
    if not m:
        return raw, ""
    return raw[: m.start()], raw[m.end() :]


def parse_headers(head: str) -> list[Header]:
    """Parse and unfold a header section (RFC 5322 section 2.2.3)."""
    headers: list[Header] = []
    for line in re.split(r"\r?\n", head):
        if line == "":
            continue
        if line[0] in " \t" and headers:
            headers[-1].value += line  # unfolding removes only the CRLF
            continue
        colon = line.find(":")
        if colon <= 0:
            continue
        headers.append(Header(line[:colon].strip(), line[colon + 1 :].lstrip(" \t")))
    for h in headers:
        h.value = h.value.strip(" \t")
    return headers


def get_header(headers: list[Header], name: str) -> str | None:
    n = name.lower()
    for h in headers:
        if h.name.lower() == n:
            return h.value
    return None


def get_headers(headers: list[Header], name: str) -> list[str]:
    n = name.lower()
    return [h.value for h in headers if h.name.lower() == n]


def parse_param_header(value: str | None) -> tuple[str, dict[str, str]]:
    """Parse 'type/subtype; a=b; c="d"' into a lower-cased value and params."""
    if not value:
        return "", {}
    params: dict[str, str] = {}
    i = value.find(";")
    main = (value if i == -1 else value[:i]).strip().lower()
    if i == -1:
        return main, params
    rest = value[i + 1 :]
    i = 0
    n = len(rest)
    while i < n:
        while i < n and (rest[i].isspace() or rest[i] == ";"):
            i += 1
        eq = rest.find("=", i)
        if eq == -1:
            break
        key = rest[i:eq].strip().lower()
        i = eq + 1
        while i < n and rest[i].isspace():
            i += 1
        val = ""
        if i < n and rest[i] == '"':
            i += 1
            while i < n and rest[i] != '"':
                if rest[i] == "\\" and i + 1 < n:
                    i += 1
                val += rest[i]
                i += 1
            i += 1
        else:
            end = rest.find(";", i)
            val = (rest[i:] if end == -1 else rest[i:end]).strip()
            i = n if end == -1 else end
        if key:
            params[key] = val
    return main, params


# ---------------------------------------------------------------------------
# RFC 2047 encoded words

_ENCODED_WORD = re.compile(r"=\?([^?\s]+)\?([bBqQ])\?([^?\s]*)\?=")


def _b64decode_loose(text: str) -> bytes:
    clean = re.sub(r"[^A-Za-z0-9+/]", "", text)
    clean += "=" * (-len(clean) % 4)
    try:
        return base64.b64decode(clean)
    except (binascii.Error, ValueError):
        return b""


def decode_encoded_words(value: str) -> str:
    """Decode RFC 2047 encoded-words in an unstructured header value."""
    # Whitespace between two adjacent encoded words is dropped (RFC 2047 sec 6.2).
    joined = re.sub(r"(\?=)\s+(?==\?)", r"\1", value)

    def repl(m: re.Match[str]) -> str:
        charset = m.group(1).split("*")[0]  # strip RFC 2231 language
        enc, text = m.group(2).upper(), m.group(3)
        if enc == "B":
            data = _b64decode_loose(text)
        else:
            s = re.sub(r"=([0-9A-Fa-f]{2})", lambda x: chr(int(x.group(1), 16)), text.replace("_", " "))
            data = binary_to_bytes(s)
        return decode_charset(data, charset)

    return _from_binary_if_utf8(_ENCODED_WORD.sub(repl, joined))


def _from_binary_if_utf8(s: str) -> str:
    # A value that held raw 8-bit UTF-8 (RFC 6532) arrives as a binary string.
    if not re.search(r"[\x80-\xff]", s) or re.search(r"[^\x00-\xff]", s):
        return s
    try:
        return binary_to_bytes(s).decode("utf-8")
    except UnicodeDecodeError:
        return s


def encode_words_if_needed(text: str) -> str:
    """Encode a header value with RFC 2047 "B" words if it is not plain ASCII."""
    if re.fullmatch(r"[\x20-\x7e]*", text):
        return text
    words: list[str] = []
    chunk = ""
    for ch in text:
        # 39 bytes of UTF-8 become 52 base64 chars: each word is 64 chars, well under 75.
        if len((chunk + ch).encode("utf-8")) > 39:
            words.append(chunk)
            chunk = ""
        chunk += ch
    if chunk:
        words.append(chunk)
    return " ".join(f"=?UTF-8?B?{base64.b64encode(w.encode('utf-8')).decode('ascii')}?=" for w in words)


# ---------------------------------------------------------------------------
# Header output


def fold_header(name: str, value: str) -> str:
    """Fold a header line at whitespace so lines stay under 78 characters where possible."""
    line = f"{name}: {value}"
    if len(line) <= 78:
        return line
    out: list[str] = []
    current = ""
    for token in re.split(r"(?= )", line):
        if token == "":
            continue
        # Never break right after "Name:", so the first line always holds some value.
        if len(current) + len(token) > 76 and current.strip() != "" and current != f"{name}:":
            out.append(current)
            current = token
        else:
            current += token
    if current:
        out.append(current)
    return CRLF.join(out)


def fold_opaque(name: str, value: str) -> str:
    """Fold a long value with no spaces (base64, JWS) by inserting CRLF + space.

    Returns only the value; readers must remove all whitespace when unfolding.
    """
    first = 76 - len(name) - 2
    if len(value) <= first:
        return value
    lines = [value[:first]]
    for i in range(first, len(value), 75):
        lines.append(" " + value[i : i + 75])
    return CRLF.join(lines)


# ---------------------------------------------------------------------------
# Transfer encodings


def decode_transfer(body: str, encoding: str) -> bytes:
    if encoding == "base64":
        return _b64decode_loose(body)
    if encoding == "quoted-printable":
        s = re.sub(r"[ \t]+(?=\r?\n)", "", body)
        s = re.sub(r"=\r?\n", "", s)
        s = re.sub(r"=([0-9A-Fa-f]{2})", lambda m: chr(int(m.group(1), 16)), s)
        return binary_to_bytes(s)
    return binary_to_bytes(body)


def encode_base64_lines(data: bytes) -> str:
    b64 = base64.b64encode(data).decode("ascii")
    return CRLF.join(b64[i : i + 76] for i in range(0, len(b64), 76))


def normalize_newlines(text: str) -> str:
    return re.sub(r"\r\n|\r|\n", CRLF, text)


def encode_quoted_printable(text: str) -> str:
    """Quoted-printable encode UTF-8 text with CRLF line breaks (RFC 2045 sec 6.7)."""
    out: list[str] = []
    for line in normalize_newlines(text).split(CRLF):
        data = line.encode("utf-8")
        encoded = ""
        for i, b in enumerate(data):
            is_last = i == len(data) - 1
            plain = (33 <= b <= 126 and b != 61) or (b in (32, 9) and not is_last)
            encoded += chr(b) if plain else f"={b:02X}"
        # Soft line breaks keep each line at 76 characters or fewer.
        while len(encoded) > 76:
            cut = 75
            if encoded[cut - 1] == "=":
                cut -= 1
            elif encoded[cut - 2] == "=":
                cut -= 2
            out.append(encoded[:cut] + "=")
            encoded = encoded[cut:]
        out.append(encoded)
    return CRLF.join(out)


def encode_text_body(text: str) -> tuple[str, str]:
    """Pick a transfer encoding and encode a text body. Returns (encoding, body)."""
    normalized = normalize_newlines(text)
    ascii_only = re.fullmatch(r"[\x09\x0d\x0a\x20-\x7e]*", normalized) is not None
    short_lines = all(len(line) <= 998 for line in normalized.split(CRLF))
    if ascii_only and short_lines:
        return "7bit", normalized
    return "quoted-printable", encode_quoted_printable(text)


# ---------------------------------------------------------------------------
# MIME tree


def split_multipart(body: str, boundary: str) -> list[str]:
    """Split a multipart body into its raw child entities (RFC 2046 sec 5.1.1)."""
    pattern = re.compile(r"(?:^|\r?\n)--" + re.escape(boundary) + r"(--)?[ \t]*(?=\r?\n|$)")
    parts: list[str] = []
    start = -1
    for m in pattern.finditer(body):
        if start != -1:
            parts.append(body[start : m.start()])
        if m.group(1):
            return parts  # close delimiter
        # The CRLF after the delimiter line belongs to the delimiter.
        start = m.end()
        if body.startswith("\r\n", start):
            start += 2
        elif body.startswith("\n", start):
            start += 1
    if start != -1:
        parts.append(body[start:])  # missing close delimiter: be lenient
    return parts


MAX_DEPTH = 20


def parse_entity(raw: str, parent_type: str = "", depth: int = 0) -> MimePart:
    """Parse a raw entity (binary string) into a MIME tree."""
    head, body = split_header_body(raw)
    headers = parse_headers(head)
    ct_value, ct_params = parse_param_header(get_header(headers, "Content-Type"))
    content_type = ct_value or ("message/rfc822" if parent_type == "multipart/digest" else "text/plain")
    params = ct_params if ct_value else {"charset": "us-ascii"}
    transfer_encoding = (get_header(headers, "Content-Transfer-Encoding") or "7bit").strip().lower()
    part = MimePart(headers, content_type, params, transfer_encoding)
    if content_type.startswith("multipart/") and params.get("boundary") and depth < MAX_DEPTH:
        part.children = [parse_entity(p, content_type, depth + 1) for p in split_multipart(body, params["boundary"])]
    else:
        part.body = decode_transfer(body, transfer_encoding)
    return part


def walk_parts(root: MimePart) -> Iterator[tuple[MimePart, MimePart | None]]:
    """Depth-first walk over every part in a tree, yielding (part, parent)."""
    stack: list[tuple[MimePart, MimePart | None]] = [(root, None)]
    while stack:
        part, parent = stack.pop(0)
        yield part, parent
        stack[0:0] = [(c, part) for c in part.children]


def part_text(part: MimePart) -> str:
    return decode_charset(part.body, part.params.get("charset", "utf-8"))


# ---------------------------------------------------------------------------
# Output


@dataclass
class OutPart:
    headers: list[tuple[str, str]]
    #: Encoded body (already transfer encoded, CRLF line ends).
    body: str = ""
    children: list[OutPart] | None = None
    boundary: str = ""


def serialize_part(p: OutPart) -> str:
    # A value that already holds CRLF was folded by the caller.
    head = CRLF.join(f"{n}: {v}" if CRLF in v else fold_header(n, v) for n, v in p.headers)
    if p.children is not None:
        kids = "".join(f"--{p.boundary}{CRLF}{serialize_part(c)}{CRLF}" for c in p.children)
        return f"{head}{CRLF}{CRLF}{kids}--{p.boundary}--{CRLF}"
    return f"{head}{CRLF}{CRLF}{p.body}"
