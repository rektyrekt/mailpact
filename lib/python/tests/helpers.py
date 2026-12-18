from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from mailpact import AuthResults, DkimResult, SigningKey, build_keys_file

HERE = Path(__file__).parent
REPO = HERE.parent.parent.parent
FIXTURES = HERE / "fixtures"
_PRIV: dict[str, dict[str, Any]] = json.loads((REPO / "lib" / "typescript" / "test" / "fixtures" / "example-private-keys.json").read_text())


def example(name: str) -> bytes:
    return (REPO / "examples" / name).read_bytes()


def example_json(name: str) -> Any:
    return json.loads((REPO / "examples" / name).read_text())


def signing_key(domain: str) -> SigningKey:
    jwk = _PRIV[domain]
    return SigningKey(jwk, jwk["kid"], "EdDSA")


def public_keys(domain: str) -> dict[str, Any]:
    pub = {k: v for k, v in _PRIV[domain].items() if k != "d"}
    return build_keys_file([pub])


def passing_auth(domain: str) -> AuthResults:
    """Pretend our own mail server verified DKIM and DMARC for the From domain."""
    return AuthResults([DkimResult("pass", domain)], spf="pass", dmarc="pass")


def with_dkim_header(raw: str, domain: str, names: list[str]) -> str:
    """Add a DKIM-Signature header (not cryptographically valid) whose h= covers the given names."""
    return f"DKIM-Signature: v=1; a=ed25519-sha256; d={domain}; s=sel; h={':'.join(names)}; bh=x; b=x\r\n{raw}"
