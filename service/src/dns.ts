/**
 * DNS: the records a domain needs, checking them, and a resolver that answers
 * for the domains this service signs for (so local delivery and tests never
 * depend on the outside DNS).
 */
import { createPrivateKey, createPublicKey, generateKeyPairSync } from "node:crypto";
import { promises as dnsPromises } from "node:dns";
import { DNS_LABEL, DNS_VERSION, parseDnsRecord } from "mailpact";
import type { DnsResolver, ServiceConfig } from "./config.js";
import type { Domain, Store } from "./db.js";

export const VERIFY_LABEL = "_mailpact-verify";

/** A DKIM key from an existing RSA private key (PEM). Throws if it isn't one. */
export function dkimKeyFromPem(pem: string): { privatePem: string; publicB64: string } {
  const privateKey = createPrivateKey(pem);
  if (privateKey.asymmetricKeyType !== "rsa") throw new Error("MPS_DKIM_PRIVATE_KEY must be an RSA private key");
  const bits = privateKey.asymmetricKeyDetails?.modulusLength ?? 0;
  if (bits < 1024 || bits > 4096) throw new Error("MPS_DKIM_PRIVATE_KEY must be 1024 to 4096 bits (2048 is usual)");
  return {
    privatePem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    publicB64: createPublicKey(privateKey).export({ type: "spki", format: "der" }).toString("base64"),
  };
}

export function generateDkimKey(): { privatePem: string; publicB64: string } {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return {
    privatePem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    publicB64: publicKey.export({ type: "spki", format: "der" }).toString("base64"),
  };
}

export interface DnsRecordToAdd {
  /** What it is for, in plain words. */
  purpose: string;
  type: "TXT" | "MX";
  /** Full record name. */
  name: string;
  /** The name relative to the domain ("@" = the domain itself), as most DNS dashboards want it. */
  host: string;
  value: string;
  priority?: number;
  required: boolean;
  note?: string;
}

export function policyUrl(cfg: ServiceConfig, domain: string): string {
  return domain === cfg.serviceDomain ? `${cfg.publicBaseUrl}/.well-known/mailpact.json` : `${cfg.publicBaseUrl}/v0/policy/${domain}/mailpact.json`;
}

export function keysUrl(cfg: ServiceConfig, domain: string): string {
  return `${cfg.publicBaseUrl}/v0/policy/${domain}/mailpact-keys.json`;
}

export function dkimValue(d: Domain): string {
  return `v=DKIM1; k=rsa; p=${d.dkim_public_b64}`;
}

/** Where a domain's MX must point: SES's receiving host for customer domains when SES is on, else our own mail host. */
export function mxHostFor(cfg: ServiceConfig, d: Domain): string {
  return cfg.ses && d.account_id !== null ? `inbound-smtp.${cfg.ses.region}.amazonaws.com` : cfg.mailHost;
}

/** What the domain's SPF record must contain for our sending to pass. */
export function spfMechanismFor(cfg: ServiceConfig, d: Domain): string {
  return cfg.ses && d.account_id !== null ? "include:amazonses.com" : `a:${cfg.mailHost}`;
}

/** Everything a domain owner adds at their DNS provider. */
export function recordsFor(cfg: ServiceConfig, d: Domain): DnsRecordToAdd[] {
  const mxHost = mxHostFor(cfg, d);
  const spf = spfMechanismFor(cfg, d);
  const rel = (name: string) => (name === d.name ? "@" : name.slice(0, -(d.name.length + 1)));
  const rec = (r: Omit<DnsRecordToAdd, "host">): DnsRecordToAdd => ({ ...r, host: rel(r.name) });
  const out: DnsRecordToAdd[] = [];
  if (d.account_id !== null)
    out.push(rec({ purpose: "Proves you own this domain", type: "TXT", name: `${VERIFY_LABEL}.${d.name}`, value: `mps-verify=${d.verify_token}`, required: true }));
  out.push(
    rec({ purpose: "Sends this domain's mail to the service", type: "MX", name: d.name, value: mxHost, priority: 10, required: true, note: "Replaces any other MX records: all mail for this domain will come to the service." }),
    rec({
      purpose: "DKIM: lets receivers check that mail really came from this domain",
      type: "TXT",
      name: `${d.dkim_selector}._domainkey.${d.name}`,
      value: dkimValue(d),
      required: true,
      note: "Long value: paste it whole. Some DNS dashboards split it into 255-character pieces automatically; that is fine.",
    }),
    rec({
      purpose: "SPF: lists the servers allowed to send this domain's mail",
      type: "TXT",
      name: d.name,
      value: `v=spf1 ${spf} ~all`,
      required: false,
      note: `A domain may have only one SPF record. If it already has one, add ${spf} to it.`,
    }),
    rec({ purpose: "DMARC: tells receivers what to do with mail that fails the checks", type: "TXT", name: `_dmarc.${d.name}`, value: "v=DMARC1; p=none", required: false, note: "Start with p=none; move to p=quarantine once mail flows well." }),
    rec({ purpose: "Mailpact discovery: tells other agents this domain speaks Mailpact", type: "TXT", name: `${DNS_LABEL}.${d.name}`, value: `v=${DNS_VERSION}; policy=${policyUrl(cfg, d.name)}`, required: false }),
  );
  return out;
}

function enoent(name: string): Error {
  return Object.assign(new Error(`queryTxt ENOTFOUND ${name}`), { code: "ENOTFOUND" });
}

/**
 * A resolver that answers DKIM, DMARC and Mailpact TXT lookups for domains this
 * service signs for (its own domain and verified customer domains) from the
 * database, and sends everything else to `fallback`.
 */
export function serviceResolver(cfg: ServiceConfig, store: Store, fallback?: DnsResolver): DnsResolver {
  const next: DnsResolver = fallback ?? (async (name, rr) => (await dnsPromises.resolve(name, rr)) as string[][] | string[]);
  return async (name, rr) => {
    const n = name.toLowerCase().replace(/\.$/, "");
    if (rr === "TXT") {
      const m = /^([^.]+)\._domainkey\.(.+)$/.exec(n);
      if (m) {
        const d = store.domain(m[2]!);
        if (d && (d.status === "verified" || d.account_id === null)) {
          if (d.dkim_selector === m[1]) return [[dkimValue(d)]];
          throw enoent(name);
        }
      }
      const dm = /^_dmarc\.(.+)$/.exec(n);
      if (dm) {
        const d = store.domain(dm[1]!);
        if (d && d.account_id === null) return [["v=DMARC1; p=none"]];
      }
    }
    return next(name, rr);
  };
}

export interface RecordCheck {
  name: string;
  type: string;
  ok: boolean;
  required: boolean;
  found?: string[];
}

async function txt(resolver: DnsResolver, name: string): Promise<string[]> {
  try {
    const r = await resolver(name, "TXT");
    return (r as (string[] | string)[]).map((x) => (Array.isArray(x) ? x.join("") : x));
  } catch {
    return [];
  }
}

async function mx(resolver: DnsResolver, name: string): Promise<string[]> {
  try {
    const r = (await resolver(name, "MX")) as unknown as { exchange: string }[];
    return r.map((x) => x.exchange.toLowerCase().replace(/\.$/, ""));
  } catch {
    return [];
  }
}

/** Look up each record the domain should have. Uses the real DNS (or the configured resolver). */
export async function checkRecords(cfg: ServiceConfig, d: Domain, resolver: DnsResolver): Promise<RecordCheck[]> {
  const out: RecordCheck[] = [];
  for (const r of recordsFor(cfg, d)) {
    if (r.type === "MX") {
      const found = await mx(resolver, r.name);
      out.push({ name: r.name, type: "MX", required: r.required, ok: found.includes(mxHostFor(cfg, d).toLowerCase()), found });
      continue;
    }
    const found = await txt(resolver, r.name);
    const norm = (s: string) => s.replace(/\s+/g, "");
    let ok: boolean;
    if (r.name.startsWith(`${DNS_LABEL}.`)) ok = found.some((f) => parseDnsRecord(f)?.policy === policyUrl(cfg, d.name));
    else if (r.value.startsWith("v=spf1")) ok = found.some((f) => f.startsWith("v=spf1") && f.includes(spfMechanismFor(cfg, d)));
    else if (r.value.startsWith("v=DMARC1")) ok = found.some((f) => f.startsWith("v=DMARC1"));
    else ok = found.some((f) => norm(f) === norm(r.value));
    out.push({ name: r.name, type: "TXT", required: r.required, ok, found });
  }
  return out;
}
