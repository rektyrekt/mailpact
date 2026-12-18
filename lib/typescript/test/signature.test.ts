import { FlattenedSign, importJWK } from "jose";
import { describe, expect, it } from "vitest";
import { INTENT_JWS_TYP, buildKeysFile, signIntent, validateKeysFile, verifyIntentSignature } from "../src/index.js";
import { publicKeys, signingKey } from "./helpers.js";

const bytes = new TextEncoder().encode('{"@type":"Intent"}');

/** Sign with a hand-made protected header, as some other protocol using the same key might. */
async function signWithHeader(header: Record<string, unknown>): Promise<string> {
  const k = signingKey("acme.example");
  const jws = await new FlattenedSign(bytes).setProtectedHeader({ alg: "EdDSA", kid: k.kid, ...header }).sign(await importJWK(k.privateKey as never, "EdDSA"));
  return `${jws.protected}..${jws.signature}`;
}

describe("signature type tag (typ)", () => {
  it("signs with typ mailpact-intent and verifies", async () => {
    const sig = await signIntent(bytes, signingKey("acme.example"));
    const header = JSON.parse(Buffer.from(sig.split(".")[0]!, "base64url").toString());
    expect(header.typ).toBe(INTENT_JWS_TYP);
    expect((await verifyIntentSignature(sig, bytes, publicKeys("acme.example"))).status).toBe("valid");
  });

  it("accepts the long form and any letter case", async () => {
    for (const typ of ["application/mailpact-intent", "Mailpact-Intent"])
      expect((await verifyIntentSignature(await signWithHeader({ typ }), bytes, publicKeys("acme.example"))).status, typ).toBe("valid");
  });

  it("refuses a signature with no typ or another typ, even from the right key", async () => {
    for (const header of [{}, { typ: "JWT" }, { typ: "dpop+jwt" }]) {
      const r = await verifyIntentSignature(await signWithHeader(header), bytes, publicKeys("acme.example"));
      expect(r.status, JSON.stringify(header)).toBe("malformed");
      expect(r.error).toMatch(/typ/);
    }
  });
});

describe("key revocation", () => {
  it("refuses a signature made with a revoked key id", async () => {
    const sig = await signIntent(bytes, signingKey("acme.example"));
    const keys = publicKeys("acme.example");
    const kid = keys.keys[0]!.kid!;
    // The domain moved to a new key and listed the old one as revoked.
    const rotated = { ...buildKeysFile([{ ...keys.keys[0]!, kid: "acme-2027" }], [kid]) };
    const r = await verifyIntentSignature(sig, bytes, rotated);
    expect(r.status).toBe("revoked");
  });

  it("checks keys files: no duplicate kids, no kid both published and revoked", () => {
    const k = publicKeys("acme.example").keys[0]!;
    expect(validateKeysFile({ keys: [k, k] }).ok).toBe(false);
    expect(validateKeysFile({ keys: [k], revoked: [k.kid] }).ok).toBe(false);
    expect(validateKeysFile({ keys: [k], revoked: "x" }).ok).toBe(false);
    expect(validateKeysFile({ keys: [k], revoked: ["old-1"] }).ok).toBe(true);
    expect(() => buildKeysFile([k], [k.kid!])).toThrow();
  });
});
