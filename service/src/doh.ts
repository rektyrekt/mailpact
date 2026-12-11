/**
 * DNS lookups over HTTPS (RFC 8484 JSON flavour), for runtimes without a
 * system resolver. Answers in the same shapes as node:dns, which is what
 * mailauth and the Mailpact library expect.
 */
import type { DnsResolver } from "./config.js";

const TYPES: Record<string, number> = { A: 1, CNAME: 5, PTR: 12, MX: 15, TXT: 16, AAAA: 28 };

function dnsError(code: string, name: string): Error {
  return Object.assign(new Error(`query ${code} ${name}`), { code, hostname: name });
}

/** "a" "b" -> ["a", "b"] (the JSON API gives TXT data as quoted strings). */
export function txtChunks(data: string): string[] {
  const out: string[] = [];
  const re = /"((?:[^"\\]|\\.)*)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(data))) out.push(m[1]!.replace(/\\(\d{3}|.)/g, (_, e: string) => (e.length === 3 ? String.fromCharCode(parseInt(e, 10)) : e)));
  return out.length ? out : [data];
}

export function dohResolver(fetchFn: typeof fetch = fetch, endpoint = "https://cloudflare-dns.com/dns-query"): DnsResolver {
  return async (name, rrtype) => {
    const type = TYPES[rrtype];
    if (!type) throw dnsError("ENOTIMP", name);
    const res = await fetchFn(`${endpoint}?name=${encodeURIComponent(name)}&type=${rrtype}`, { headers: { accept: "application/dns-json" } });
    if (!res.ok) throw dnsError("ESERVFAIL", name);
    const j = (await res.json()) as { Status: number; Answer?: { type: number; data: string }[] };
    if (j.Status === 3) throw dnsError("ENOTFOUND", name);
    if (j.Status !== 0) throw dnsError("ESERVFAIL", name);
    const answers = (j.Answer ?? []).filter((a) => a.type === type).map((a) => a.data);
    if (!answers.length) throw dnsError("ENODATA", name);
    if (rrtype === "TXT") return answers.map(txtChunks);
    if (rrtype === "MX")
      return answers.map((d) => {
        const [p, host] = d.split(/\s+/);
        return { priority: Number(p), exchange: (host ?? "").replace(/\.$/, "") };
      }) as never;
    return answers.map((d) => d.replace(/\.$/, ""));
  };
}
