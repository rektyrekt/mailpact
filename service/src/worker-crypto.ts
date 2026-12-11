/**
 * The Workers runtime's node:crypto knows digests as "sha256", while mailauth
 * passes OpenSSL's "rsa-sha256" (which Node accepts). Translate, so DKIM
 * signing and checking work the same in both. Imported first by worker.ts.
 */
import crypto from "node:crypto";

const norm = (a: unknown) => (typeof a === "string" && /^rsa-sha(1|256)$/i.test(a) ? a.slice(4) : a);
const sign = crypto.sign;
const verify = crypto.verify;
(crypto as { sign: unknown }).sign = (a: unknown, ...rest: unknown[]) => (sign as (...x: unknown[]) => unknown)(norm(a), ...rest);
(crypto as { verify: unknown }).verify = (a: unknown, ...rest: unknown[]) => (verify as (...x: unknown[]) => unknown)(norm(a), ...rest);
