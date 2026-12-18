/**
 * Layer 4 signing: a detached JWS (RFC 7515 appendix F) over the exact bytes of
 * the intent part, carried in the Mailpact-Signature header.
 *
 * Header value format: BASE64URL(protected header) ".." BASE64URL(signature)
 */
import {
  FlattenedSign,
  flattenedVerify,
  createLocalJWKSet,
  exportJWK,
  generateKeyPair,
  importJWK,
  type CryptoKey,
  type JWK,
  type JSONWebKeySet,
  type KeyObject,
} from "jose";

/** Algorithms a Mailpact receiver accepts. No "none", no shared-secret MACs. */
export const ALLOWED_ALGORITHMS = ["EdDSA", "Ed25519", "ES256"] as const;
export const DEFAULT_ALGORITHM = "EdDSA";
/**
 * The JWS "typ" every Mailpact intent signature carries (RFC 8725 section 3.11, explicit
 * typing). Receivers refuse any other value, so a signature the same key made for some other
 * purpose can't be passed off as a signed intent, and the reverse.
 */
export const INTENT_JWS_TYP = "mailpact-intent";

/** RFC 7515 4.1.9: "typ" is compared case-insensitively, and "application/" may be left off. */
export function isIntentTyp(typ: unknown): boolean {
  if (typeof typ !== "string") return false;
  const t = typ.toLowerCase();
  return t === INTENT_JWS_TYP || t === `application/${INTENT_JWS_TYP}`;
}

export interface SigningKey {
  /** Private key: a CryptoKey, Node KeyObject or private JWK. */
  privateKey: CryptoKey | KeyObject | JWK;
  /** Key id; must match a "kid" in the sender domain's mailpact-keys.json. */
  kid: string;
  /** Defaults to EdDSA (Ed25519 keys). */
  alg?: string;
}

/** A function that returns the public key for a JWS header, as jose expects. */
export type KeyResolver = ReturnType<typeof createLocalJWKSet>;

export interface MailpactKeysFile extends JSONWebKeySet {
  mailpact?: string;
  /**
   * Key ids the domain has withdrawn (for example after a leak). A signature made with
   * one of these is refused even if a stale copy of the key is still around.
   */
  revoked?: string[];
}

async function toKey(k: CryptoKey | KeyObject | JWK, alg: string): Promise<CryptoKey | KeyObject | Uint8Array> {
  if (typeof k === "object" && k !== null && "kty" in k) return importJWK(k as JWK, alg);
  return k as CryptoKey | KeyObject;
}

/** Sign intent bytes; returns the Mailpact-Signature header value. */
export async function signIntent(bytes: Uint8Array, key: SigningKey): Promise<string> {
  const alg = key.alg ?? DEFAULT_ALGORITHM;
  if (!(ALLOWED_ALGORITHMS as readonly string[]).includes(alg)) throw new Error(`Algorithm ${alg} is not allowed`);
  if (!key.kid) throw new Error("A signing key needs a kid");
  const jws = await new FlattenedSign(bytes).setProtectedHeader({ alg, kid: key.kid, typ: INTENT_JWS_TYP }).sign(await toKey(key.privateKey, alg));
  return `${jws.protected}..${jws.signature}`;
}

export type SignatureStatus = "valid" | "missing" | "malformed" | "unknown-key" | "revoked" | "invalid";

export interface SignatureResult {
  status: SignatureStatus;
  kid?: string;
  alg?: string;
  error?: string;
}

/** Remove folding whitespace and split a detached compact JWS. */
export function parseSignatureHeader(value: string): { protected: string; signature: string } | null {
  const compact = value.replace(/\s+/g, "");
  const m = /^([A-Za-z0-9_-]+)\.\.([A-Za-z0-9_-]+)$/.exec(compact);
  if (!m) return null;
  return { protected: m[1]!, signature: m[2]! };
}

function decodeProtected(p: string): Record<string, unknown> | null {
  try {
    const h = JSON.parse(Buffer.from(p, "base64url").toString("utf8"));
    return typeof h === "object" && h !== null ? h : null;
  } catch {
    return null;
  }
}

/**
 * Verify the Mailpact-Signature header against the exact intent bytes. Call this
 * before parsing the bytes as JSON.
 */
export async function verifyIntentSignature(
  header: string | undefined | null,
  bytes: Uint8Array,
  keys: KeyResolver | MailpactKeysFile,
): Promise<SignatureResult> {
  if (!header) return { status: "missing" };
  const parts = parseSignatureHeader(header);
  if (!parts) return { status: "malformed", error: "not a detached compact JWS" };
  const ph = decodeProtected(parts.protected);
  if (!ph) return { status: "malformed", error: "protected header is not JSON" };
  const kid = typeof ph.kid === "string" ? ph.kid : undefined;
  const alg = typeof ph.alg === "string" ? ph.alg : undefined;
  if (!kid) return { status: "malformed", alg, error: "protected header has no kid" };
  if (ph.crit !== undefined) return { status: "malformed", kid, alg, error: "crit header parameters are not supported" };
  if (!isIntentTyp(ph.typ)) return { status: "malformed", kid, alg, error: `typ must be "${INTENT_JWS_TYP}"` };
  if (typeof keys !== "function" && Array.isArray(keys.revoked) && keys.revoked.includes(kid))
    return { status: "revoked", kid, alg, error: `key ${kid} has been revoked by the sender's domain` };
  const resolver = typeof keys === "function" ? keys : createLocalJWKSet(keys);
  try {
    // Detached JWS: the payload is our exact bytes, base64url-encoded as in the signing input.
    const payload = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64url");
    await flattenedVerify({ protected: parts.protected, payload, signature: parts.signature }, resolver, {
      algorithms: [...ALLOWED_ALGORITHMS],
    });
    return { status: "valid", kid, alg };
  } catch (e) {
    const code = (e as { code?: string }).code ?? "";
    const error = (e as Error).message;
    if (code === "ERR_JWKS_NO_MATCHING_KEY" || code === "ERR_JWKS_MULTIPLE_MATCHING_KEYS") return { status: "unknown-key", kid, alg, error };
    if (code === "ERR_JOSE_ALG_NOT_ALLOWED" || code === "ERR_JWS_INVALID") return { status: "malformed", kid, alg, error };
    return { status: "invalid", kid, alg, error };
  }
}

/** Check that an object is a usable mailpact-keys.json (a JWKS with only public keys). */
export function validateKeysFile(obj: unknown): { ok: boolean; errors: string[] } {
  const errors: string[] = [];
  const o = obj as Record<string, unknown> | null;
  if (typeof o !== "object" || o === null || !Array.isArray(o.keys)) return { ok: false, errors: ["keys file must be an object with a keys array"] };
  const kids = new Set<string>();
  (o.keys as unknown[]).forEach((k, i) => {
    const key = k as Record<string, unknown>;
    if (typeof key !== "object" || key === null) return errors.push(`keys[${i}] must be an object`);
    if (typeof key.kid !== "string" || !key.kid) errors.push(`keys[${i}] needs a kid`);
    else if (kids.has(key.kid)) errors.push(`keys[${i}]: kid ${key.kid} is listed twice`);
    else kids.add(key.kid);
    if (typeof key.kty !== "string") errors.push(`keys[${i}] needs a kty`);
    if ("d" in key) errors.push(`keys[${i}] contains private key material (d)`);
    return undefined;
  });
  if (o.revoked !== undefined) {
    if (!Array.isArray(o.revoked) || !o.revoked.every((r) => typeof r === "string" && r)) errors.push("revoked must be a list of key ids");
    else for (const r of o.revoked as string[]) if (kids.has(r)) errors.push(`kid ${r} is both published and revoked`);
  }
  return { ok: errors.length === 0, errors };
}

/** Generate a new Ed25519 signing key and the matching public keys-file entry. */
export async function generateSigningKey(kid: string): Promise<{ signingKey: SigningKey; privateJwk: JWK; publicJwk: JWK }> {
  const { privateKey, publicKey } = await generateKeyPair("EdDSA", { crv: "Ed25519", extractable: true });
  const privateJwk = { ...(await exportJWK(privateKey)), kid, alg: "EdDSA", use: "sig" };
  const publicJwk = { ...(await exportJWK(publicKey)), kid, alg: "EdDSA", use: "sig" };
  return { signingKey: { privateKey, kid, alg: "EdDSA" }, privateJwk, publicJwk };
}

/**
 * Build a mailpact-keys.json document from public JWKs. `revoked` lists key ids that must
 * no longer be trusted (see the spec's key rotation and revocation rules).
 */
export function buildKeysFile(publicJwks: JWK[], revoked: string[] = []): MailpactKeysFile {
  for (const k of publicJwks) if ("d" in k) throw new Error("Refusing to publish a private key");
  const file: MailpactKeysFile = { mailpact: "0.1", keys: publicJwks };
  if (revoked.length) file.revoked = [...new Set(revoked)];
  const v = validateKeysFile(file);
  if (!v.ok) throw new Error(v.errors.join("; "));
  return file;
}
