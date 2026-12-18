/**
 * "Bring your own domain": what a domain owner must publish so their agent's
 * address (any local part, any domain they control) works with Mailpact, and
 * a check of what is already in DNS.
 */
import { resolveMx as nodeResolveMx, resolveTxt as nodeResolveTxt } from "node:dns/promises";
import type { JWK } from "jose";
import {
  DNS_LABEL,
  DNS_VERSION,
  type FetchLike,
  type MailpactPolicy,
  WELL_KNOWN_PATH,
  buildKeysFile,
  domainOf,
  fetchPolicy,
  lookupDnsRecord,
} from "mailpact";
import type { LoadedConfig } from "./config.js";

export interface DnsRecordToAdd {
  type: "TXT" | "MX" | "CNAME";
  name: string;
  value: string;
  why: string;
}

export interface DomainSetup {
  domain: string;
  records: DnsRecordToAdd[];
  /** Files to serve over HTTPS at https://<domain>/.well-known/... */
  files: { url: string; contents: unknown }[];
  notes: string[];
}

export function publicJwkOf(jwk: JWK): JWK {
  const { d: _d, p: _p, q: _q, dp: _dp, dq: _dq, qi: _qi, ...pub } = jwk;
  return pub;
}

/** Everything to publish for the agent's domain. */
export function domainSetup(config: LoadedConfig, opts: { acceptTypes?: string[]; abuseContact?: string } = {}): DomainSetup {
  const domain = domainOf(config.address).toLowerCase();
  const base = `https://${domain}/.well-known`;
  const policy: MailpactPolicy = {
    mailpact: "0.1",
    accepts_agent_mail: true,
    addresses: { [config.address]: opts.acceptTypes ?? config.receiving?.allow ?? DEFAULT_ALLOW },
    default: "human",
    rate_limit: { per_sender_per_day: 50 },
    require: ["mailpact-signature"],
    keys: `${base}/mailpact-keys.json`,
    abuse_contact: opts.abuseContact ?? config.address,
  };
  const files: DomainSetup["files"] = [{ url: `${base}/mailpact.json`, contents: policy }];
  if (config.signingJwk) files.push({ url: `${base}/mailpact-keys.json`, contents: buildKeysFile([publicJwkOf(config.signingJwk)]) });
  return {
    domain,
    records: [
      { type: "TXT", name: `${DNS_LABEL}.${domain}`, value: `v=${DNS_VERSION}; policy=${base}/mailpact.json`, why: "Tells other agents this domain speaks Mailpact and where its policy is." },
      { type: "MX", name: domain, value: "(your mail provider's MX host)", why: "Delivers mail for the agent's address to your mailbox." },
      { type: "TXT", name: domain, value: "v=spf1 include:(your provider) -all", why: "SPF: says which servers may send for the domain." },
      { type: "TXT", name: `(selector)._domainkey.${domain}`, value: "(DKIM public key from your provider)", why: "DKIM: receivers check the signature on every message. Required by Mailpact." },
      { type: "TXT", name: `_dmarc.${domain}`, value: `v=DMARC1; p=quarantine; rua=mailto:${opts.abuseContact ?? config.address}`, why: "DMARC: Mailpact receivers require DKIM/DMARC alignment with the From domain." },
    ],
    files,
    notes: [
      "Any local part works (support@, claude@, anything): mail routing is decided by your provider, Mailpact only needs the domain records above.",
      "Make sure your provider's DKIM signature covers the headers the server lists in each send (Agent-of, Mailpact-*). If it cannot, configure mailbox.dkim so the server signs.",
      config.signingJwk ? "mailpact-keys.json above holds only your PUBLIC key." : "No signingKey configured: the agent will send disclosed mail without signed intents until you add one (mailpact-mcp init makes one).",
    ],
  };
}

export const DEFAULT_ALLOW = ["schedule.*", "info.*", "task.*", "mailpact.*"];

export interface DomainCheckItem {
  name: string;
  ok: boolean;
  found?: string;
  advice?: string;
}

export interface DomainCheckDeps {
  resolveTxt?: (name: string) => Promise<string[][]>;
  resolveMx?: (name: string) => Promise<{ exchange: string; priority: number }[]>;
  fetch?: FetchLike;
}

async function txt(name: string, deps: DomainCheckDeps): Promise<string[]> {
  try {
    return (await (deps.resolveTxt ?? nodeResolveTxt)(name)).map((c) => c.join(""));
  } catch {
    return [];
  }
}

/** Check what a domain already publishes. Read-only. */
export async function checkDomain(domain: string, deps: DomainCheckDeps = {}, dkimSelector?: string): Promise<DomainCheckItem[]> {
  const d = domain.toLowerCase().replace(/\.$/, "");
  const items: DomainCheckItem[] = [];
  let mx: { exchange: string }[] = [];
  try {
    mx = await (deps.resolveMx ?? nodeResolveMx)(d);
  } catch {
    mx = [];
  }
  items.push(mx.length ? { name: "MX", ok: true, found: mx.map((m) => m.exchange).join(", ") } : { name: "MX", ok: false, advice: "Add your mail provider's MX record so the agent can receive mail." });
  const spf = (await txt(d, deps)).filter((t) => t.toLowerCase().startsWith("v=spf1"));
  items.push(spf.length === 1 ? { name: "SPF", ok: true, found: spf[0]! } : { name: "SPF", ok: false, advice: spf.length ? "More than one SPF record; merge them into one." : "Add an SPF TXT record from your provider." });
  const dmarc = (await txt(`_dmarc.${d}`, deps)).filter((t) => t.toUpperCase().startsWith("V=DMARC1"));
  items.push(dmarc.length ? { name: "DMARC", ok: true, found: dmarc[0]! } : { name: "DMARC", ok: false, advice: `Add a TXT record at _dmarc.${d}.` });
  if (dkimSelector) {
    const dkim = (await txt(`${dkimSelector}._domainkey.${d}`, deps)).filter((t) => /p=/.test(t));
    items.push(dkim.length ? { name: "DKIM", ok: true, found: `${dkimSelector}._domainkey.${d}` } : { name: "DKIM", ok: false, advice: `No DKIM key at ${dkimSelector}._domainkey.${d}.` });
  } else {
    items.push({ name: "DKIM", ok: true, found: "not checked (pass a selector to check it)" });
  }
  try {
    const rec = await lookupDnsRecord(d, deps.resolveTxt ? { resolveTxt: deps.resolveTxt } : {});
    if (!rec) {
      items.push({ name: "Mailpact DNS", ok: false, advice: `Add TXT ${DNS_LABEL}.${d} "v=${DNS_VERSION}; policy=https://${d}${WELL_KNOWN_PATH}".` });
    } else {
      items.push({ name: "Mailpact DNS", ok: true, found: [rec.policy && `policy=${rec.policy}`, rec.keys && `keys=${rec.keys}`].filter(Boolean).join("; ") });
      if (rec.policy) {
        try {
          const { policy } = await fetchPolicy(rec.policy, deps.fetch ? { fetch: deps.fetch } : {});
          items.push({ name: "Mailpact policy", ok: true, found: `accepts_agent_mail=${policy.accepts_agent_mail}, keys=${policy.keys ?? "none"}` });
        } catch (e) {
          items.push({ name: "Mailpact policy", ok: false, advice: (e as Error).message });
        }
      } else {
        items.push({ name: "Mailpact policy", ok: true, found: "none (send-only: this domain publishes signing keys but doesn't take agent mail)" });
      }
    }
  } catch (e) {
    items.push({ name: "Mailpact DNS", ok: false, advice: (e as Error).message });
  }
  return items;
}
