"""Layer 4 signing: a detached JWS (RFC 7515 appendix F) over the exact bytes of
the intent part, carried in the Mailpact-Signature header.

Header value format: BASE64URL(protected header) ".." BASE64URL(signature)
"""

from __future__ import annotations

import base64
import json
import re
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from typing import Any, Literal

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec, ed25519
from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature, encode_dss_signature

#: Algorithms a Mailpact receiver accepts. No "none", no shared-secret MACs.
ALLOWED_ALGORITHMS: tuple[str, ...] = ("EdDSA", "Ed25519", "ES256")
DEFAULT_ALGORITHM = "EdDSA"
#: The JWS "typ" every Mailpact intent signature carries (RFC 8725 section 3.11, explicit
#: typing). Receivers refuse any other value, so a signature the same key made for some
#: other purpose can't be passed off as a signed intent, and the reverse.
INTENT_JWS_TYP = "mailpact-intent"


def is_intent_typ(typ: object) -> bool:
    """RFC 7515 4.1.9: "typ" is compared case-insensitively, and "application/" may be left off."""
    if not isinstance(typ, str):
        return False
    t = typ.lower()
    return t in (INTENT_JWS_TYP, f"application/{INTENT_JWS_TYP}")


JWK = dict[str, Any]
PrivateKey = ed25519.Ed25519PrivateKey | ec.EllipticCurvePrivateKey | Mapping[str, Any]
#: A keys file (mailpact-keys.json) or a function that returns candidate public JWKs for a protected header.
KeySource = Mapping[str, Any] | Callable[[Mapping[str, Any]], Sequence[Mapping[str, Any]]]


def b64url_encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def b64url_decode(s: str) -> bytes:
    if not re.fullmatch(r"[A-Za-z0-9_-]*", s):
        raise ValueError("not base64url")
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


@dataclass
class SigningKey:
    #: A cryptography private key object, or a private JWK (dict).
    private_key: PrivateKey
    #: Key id; must match a "kid" in the sender domain's mailpact-keys.json.
    kid: str
    #: Defaults to EdDSA (Ed25519 keys).
    alg: str = DEFAULT_ALGORITHM


def _private_from_jwk(jwk: Mapping[str, Any]) -> ed25519.Ed25519PrivateKey | ec.EllipticCurvePrivateKey:
    if jwk.get("kty") == "OKP" and jwk.get("crv") == "Ed25519" and "d" in jwk:
        return ed25519.Ed25519PrivateKey.from_private_bytes(b64url_decode(jwk["d"]))
    if jwk.get("kty") == "EC" and jwk.get("crv") == "P-256" and "d" in jwk:
        return ec.derive_private_key(int.from_bytes(b64url_decode(jwk["d"]), "big"), ec.SECP256R1())
    raise ValueError("unsupported private JWK (need an Ed25519 OKP or P-256 EC key with d)")


def _public_from_jwk(jwk: Mapping[str, Any]) -> ed25519.Ed25519PublicKey | ec.EllipticCurvePublicKey:
    if jwk.get("kty") == "OKP" and jwk.get("crv") == "Ed25519":
        return ed25519.Ed25519PublicKey.from_public_bytes(b64url_decode(jwk["x"]))
    if jwk.get("kty") == "EC" and jwk.get("crv") == "P-256":
        x = int.from_bytes(b64url_decode(jwk["x"]), "big")
        y = int.from_bytes(b64url_decode(jwk["y"]), "big")
        return ec.EllipticCurvePublicNumbers(x, y, ec.SECP256R1()).public_key()
    raise ValueError("unsupported public JWK")


def _key_fits(jwk: Mapping[str, Any], alg: str) -> bool:
    if jwk.get("use") not in (None, "sig"):
        return False
    if jwk.get("alg") is not None and jwk.get("alg") != alg and not ({jwk.get("alg"), alg} <= {"EdDSA", "Ed25519"}):
        return False
    if alg in ("EdDSA", "Ed25519"):
        return jwk.get("kty") == "OKP" and jwk.get("crv") == "Ed25519"
    if alg == "ES256":
        return jwk.get("kty") == "EC" and jwk.get("crv") == "P-256"
    return False


def sign_intent(data: bytes, key: SigningKey) -> str:
    """Sign intent bytes; returns the Mailpact-Signature header value."""
    alg = key.alg or DEFAULT_ALGORITHM
    if alg not in ALLOWED_ALGORITHMS:
        raise ValueError(f"Algorithm {alg} is not allowed")
    if not key.kid:
        raise ValueError("A signing key needs a kid")
    priv = _private_from_jwk(key.private_key) if isinstance(key.private_key, Mapping) else key.private_key
    protected = b64url_encode(json.dumps({"alg": alg, "kid": key.kid, "typ": INTENT_JWS_TYP}, separators=(",", ":")).encode("utf-8"))
    signing_input = f"{protected}.{b64url_encode(data)}".encode("ascii")
    if alg in ("EdDSA", "Ed25519"):
        if not isinstance(priv, ed25519.Ed25519PrivateKey):
            raise ValueError(f"{alg} needs an Ed25519 key")
        sig = priv.sign(signing_input)
    else:
        if not isinstance(priv, ec.EllipticCurvePrivateKey) or priv.curve.name != "secp256r1":
            raise ValueError("ES256 needs a P-256 key")
        r, s = decode_dss_signature(priv.sign(signing_input, ec.ECDSA(hashes.SHA256())))
        sig = r.to_bytes(32, "big") + s.to_bytes(32, "big")
    return f"{protected}..{b64url_encode(sig)}"


SignatureStatus = Literal["valid", "missing", "malformed", "unknown-key", "revoked", "invalid"]


@dataclass
class SignatureResult:
    status: SignatureStatus
    kid: str | None = None
    alg: str | None = None
    error: str | None = None


def parse_signature_header(value: str) -> tuple[str, str] | None:
    """Remove folding whitespace and split a detached compact JWS into (protected, signature)."""
    compact = re.sub(r"\s+", "", value)
    m = re.fullmatch(r"([A-Za-z0-9_-]+)\.\.([A-Za-z0-9_-]+)", compact)
    return (m.group(1), m.group(2)) if m else None


def _candidates(keys: KeySource, header: Mapping[str, Any]) -> list[Mapping[str, Any]]:
    if callable(keys):
        return list(keys(header))
    return [k for k in keys.get("keys", []) if isinstance(k, Mapping) and k.get("kid") == header.get("kid")]


def verify_intent_signature(header: str | None, data: bytes, keys: KeySource) -> SignatureResult:
    """Verify the Mailpact-Signature header against the exact intent bytes.
    Call this before parsing the bytes as JSON."""
    if not header:
        return SignatureResult("missing")
    parts = parse_signature_header(header)
    if not parts:
        return SignatureResult("malformed", error="not a detached compact JWS")
    protected, signature = parts
    try:
        ph = json.loads(b64url_decode(protected).decode("utf-8"))
        if not isinstance(ph, dict):
            raise ValueError
    except (ValueError, UnicodeDecodeError):
        return SignatureResult("malformed", error="protected header is not JSON")
    kid = ph.get("kid") if isinstance(ph.get("kid"), str) else None
    alg = ph.get("alg") if isinstance(ph.get("alg"), str) else None
    if not kid:
        return SignatureResult("malformed", alg=alg, error="protected header has no kid")
    if "crit" in ph:
        return SignatureResult("malformed", kid, alg, "crit header parameters are not supported")
    if not is_intent_typ(ph.get("typ")):
        return SignatureResult("malformed", kid, alg, f'typ must be "{INTENT_JWS_TYP}"')
    if not callable(keys) and isinstance(keys.get("revoked"), list) and kid in keys["revoked"]:
        return SignatureResult("revoked", kid, alg, f"key {kid} has been revoked by the sender's domain")
    if alg not in ALLOWED_ALGORITHMS:
        return SignatureResult("malformed", kid, alg, f'"alg" (Algorithm) Header Parameter value not allowed: {alg}')
    try:
        sig = b64url_decode(signature)
    except ValueError:
        return SignatureResult("malformed", kid, alg, "signature is not base64url")
    candidates = [k for k in _candidates(keys, ph) if _key_fits(k, alg)]
    if not candidates:
        return SignatureResult("unknown-key", kid, alg, "no applicable key found in the keys file")
    signing_input = f"{protected}.{b64url_encode(data)}".encode("ascii")
    for jwk in candidates:
        try:
            pub = _public_from_jwk(jwk)
            if isinstance(pub, ed25519.Ed25519PublicKey):
                pub.verify(sig, signing_input)
            else:
                if len(sig) != 64:
                    continue
                der = encode_dss_signature(int.from_bytes(sig[:32], "big"), int.from_bytes(sig[32:], "big"))
                pub.verify(der, signing_input, ec.ECDSA(hashes.SHA256()))
            return SignatureResult("valid", kid, alg)
        except (InvalidSignature, ValueError, KeyError):
            continue
    return SignatureResult("invalid", kid, alg, "signature verification failed")


def validate_keys_file(obj: object) -> tuple[bool, list[str]]:
    """Check that an object is a usable mailpact-keys.json (a JWKS with only public keys)."""
    if not isinstance(obj, Mapping) or not isinstance(obj.get("keys"), list):
        return False, ["keys file must be an object with a keys array"]
    errors: list[str] = []
    kids: set[str] = set()
    for i, key in enumerate(obj["keys"]):
        if not isinstance(key, Mapping):
            errors.append(f"keys[{i}] must be an object")
            continue
        if not isinstance(key.get("kid"), str) or not key["kid"]:
            errors.append(f"keys[{i}] needs a kid")
        elif key["kid"] in kids:
            errors.append(f"keys[{i}]: kid {key['kid']} is listed twice")
        else:
            kids.add(key["kid"])
        if not isinstance(key.get("kty"), str):
            errors.append(f"keys[{i}] needs a kty")
        if "d" in key:
            errors.append(f"keys[{i}] contains private key material (d)")
    if "revoked" in obj:
        revoked = obj["revoked"]
        if not isinstance(revoked, list) or not all(isinstance(r, str) and r for r in revoked):
            errors.append("revoked must be a list of key ids")
        else:
            errors += [f"kid {r} is both published and revoked" for r in revoked if r in kids]
    return not errors, errors


@dataclass
class GeneratedKey:
    signing_key: SigningKey
    private_jwk: JWK
    public_jwk: JWK


def generate_signing_key(kid: str) -> GeneratedKey:
    """Generate a new Ed25519 signing key and the matching public keys-file entry."""
    from cryptography.hazmat.primitives import serialization

    priv = ed25519.Ed25519PrivateKey.generate()
    raw_pub = priv.public_key().public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw)
    raw_priv = priv.private_bytes(serialization.Encoding.Raw, serialization.PrivateFormat.Raw, serialization.NoEncryption())
    public_jwk = {"crv": "Ed25519", "x": b64url_encode(raw_pub), "kty": "OKP", "kid": kid, "alg": "EdDSA", "use": "sig"}
    private_jwk = {"crv": "Ed25519", "d": b64url_encode(raw_priv), "x": b64url_encode(raw_pub), "kty": "OKP", "kid": kid, "alg": "EdDSA", "use": "sig"}
    return GeneratedKey(SigningKey(priv, kid, "EdDSA"), private_jwk, public_jwk)


def build_keys_file(public_jwks: Sequence[Mapping[str, Any]], revoked: Sequence[str] = ()) -> dict[str, Any]:
    """Build a mailpact-keys.json document from public JWKs. ``revoked`` lists key ids that
    must no longer be trusted (see the spec's key rotation and revocation rules)."""
    for k in public_jwks:
        if "d" in k:
            raise ValueError("Refusing to publish a private key")
    file: dict[str, Any] = {"mailpact": "0.1", "keys": [dict(k) for k in public_jwks]}
    if revoked:
        file["revoked"] = list(dict.fromkeys(revoked))
    ok, errors = validate_keys_file(file)
    if not ok:
        raise ValueError("; ".join(errors))
    return file
