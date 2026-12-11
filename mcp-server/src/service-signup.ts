/**
 * Let an agent sign itself up for a hosted Mailpact email service (the
 * service/ prototype in this repo, or any service with the same API):
 * solve the service's proof-of-work puzzle, name the responsible person,
 * and get an inbox. The person then gets an email to confirm the agent.
 */
import { createHash } from "node:crypto";
import { exportJWK, generateKeyPair, type JWK } from "jose";

export interface ServiceSignupOptions {
  /** The service's API URL, e.g. https://api.mail.example (http only for localhost). */
  serviceUrl: string;
  /** The person responsible for the agent. They get the confirmation email. */
  ownerEmail: string;
  /** The name before the @. */
  localPart: string;
  displayName?: string;
  /** Intent types to list in the service's public policy ([] = unlisted). */
  accepts?: string[];
  /** Invite code, for services that are invite-only. */
  invite?: string;
  fetch?: typeof globalThis.fetch;
}

export interface ServiceSignupResult {
  address: string;
  /** Inbox token: a secret; store it, never print it to a model. */
  token: string;
  ownerEmail: string;
  ownerConfirmed: boolean;
  claimExpiresAt: string;
  /** The service's authserv-id, for receiving.authservId. */
  authservId: string;
  baseUrl: string;
  /** The new intent-signing key (private: keep it secret). Its public half went to the service. */
  privateJwk: JWK & { kid: string };
  restrictions: unknown;
}

function zeroBits(b: Buffer): number {
  let n = 0;
  for (const byte of b) {
    if (byte === 0) {
      n += 8;
      continue;
    }
    return n + Math.clz32(byte) - 24;
  }
  return n;
}

/** Find a nonce so that SHA-256("<challenge>:<nonce>") starts with `bits` zero bits. */
export function solveChallenge(challenge: string, bits: number): string {
  for (let i = 0; ; i++) {
    const nonce = i.toString(36);
    if (zeroBits(createHash("sha256").update(`${challenge}:${nonce}`).digest()) >= bits) return nonce;
  }
}

export async function signUpWithService(opts: ServiceSignupOptions): Promise<ServiceSignupResult> {
  const u = new URL(opts.serviceUrl);
  const local = u.hostname === "localhost" || u.hostname === "127.0.0.1";
  if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) throw new Error("The service URL must use HTTPS");
  const base = opts.serviceUrl.replace(/\/+$/, "");
  const doFetch = opts.fetch ?? globalThis.fetch;
  const call = async (path: string, init?: RequestInit) => {
    const res = await doFetch(`${base}${path}`, { ...init, redirect: "error" });
    const j = (await res.json()) as Record<string, any>;
    if (!res.ok) throw new Error(j.error?.message ?? `${path} returned HTTP ${res.status}`);
    return j;
  };

  const kid = `${opts.localPart}-${new Date().toISOString().slice(0, 10)}`;
  const { privateKey, publicKey } = await generateKeyPair("EdDSA", { crv: "Ed25519", extractable: true });
  const privateJwk = { ...(await exportJWK(privateKey)), kid, alg: "EdDSA" };
  const publicJwk = { ...(await exportJWK(publicKey)), kid, alg: "EdDSA", use: "sig" };

  const ch = await call("/v0/agent-signup/challenge");
  const nonce = solveChallenge(ch.challenge, ch.difficulty);
  const r = await call("/v0/agent-signup", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      owner_email: opts.ownerEmail,
      local_part: opts.localPart,
      ...(opts.displayName ? { display_name: opts.displayName } : {}),
      ...(opts.accepts ? { accepts: opts.accepts } : {}),
      ...(opts.invite ? { invite: opts.invite } : {}),
      signing_keys: [publicJwk],
      challenge: ch.challenge,
      nonce,
    }),
  });
  return {
    address: r.address,
    token: r.token,
    ownerEmail: r.owner_email,
    ownerConfirmed: Boolean(r.owner_confirmed),
    claimExpiresAt: r.claim_expires_at,
    authservId: r.authserv_id,
    baseUrl: base,
    privateJwk,
    restrictions: r.restrictions,
  };
}
