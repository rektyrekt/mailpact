import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { JWK } from "jose";
import { type MailpactKeysFile, type SigningKey, buildKeysFile } from "../src/index.js";

const here = dirname(fileURLToPath(import.meta.url));
export const repoRoot = join(here, "..", "..", "..");

export function example(name: string): Buffer {
  return readFileSync(join(repoRoot, "examples", name));
}

export function exampleJson(name: string): unknown {
  return JSON.parse(readFileSync(join(repoRoot, "examples", name), "utf8"));
}

const priv = JSON.parse(readFileSync(join(here, "fixtures", "example-private-keys.json"), "utf8")) as Record<string, JWK>;

export function signingKey(domain: "acme.example" | "globex.example"): SigningKey {
  const jwk = priv[domain]!;
  return { privateKey: jwk, kid: jwk.kid!, alg: "EdDSA" };
}

export function publicKeys(domain: "acme.example" | "globex.example"): MailpactKeysFile {
  const { d: _d, ...pub } = priv[domain]!;
  return buildKeysFile([pub]);
}

/** Pretend our own mail server verified DKIM and DMARC for the From domain. */
export function passingAuth(domain: string) {
  return { dkim: [{ result: "pass", domain }], spf: "pass", dmarc: "pass" };
}

/** Add a DKIM-Signature header (not cryptographically valid) whose h= covers the given names. */
export function withDkimHeader(raw: string, domain: string, names: string[]): string {
  return `DKIM-Signature: v=1; a=ed25519-sha256; d=${domain}; s=sel; h=${names.join(":")}; bh=x; b=x\r\n${raw}`;
}
