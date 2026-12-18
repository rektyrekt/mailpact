import { describe, expect, it } from "vitest";
import {
  type FetchLike,
  MemoryRateLimiter,
  MemoryStopList,
  PolicyCache,
  checkSend,
  discover,
  fetchPolicy,
  keysFromDiscovery,
  keysUrlFor,
  lookupDnsRecord,
  parseDnsRecord,
  validatePolicy,
  type MailpactPolicy,
} from "../src/index.js";
import { publicKeys } from "./helpers.js";

// The policy file from the spec (Layer 3).
const specPolicy: MailpactPolicy = {
  mailpact: "0.1",
  accepts_agent_mail: true,
  addresses: {
    "scheduling@acme.example": ["schedule.*", "info.request"],
    "ap@acme.example": ["document.send", "mailpact.*"],
  },
  default: "human",
  rate_limit: { per_sender_per_day: 50 },
  require: ["mailpact-signature"],
  keys: "https://acme.example/.well-known/mailpact-keys.json",
  abuse_contact: "agent-abuse@acme.example",
};

function fakeFetch(files: Record<string, unknown>, calls: string[] = [], headers: Record<string, string> = {}): FetchLike {
  return async (url) => {
    calls.push(url);
    const body = files[url];
    return {
      ok: body !== undefined,
      status: body === undefined ? 404 : 200,
      headers: { get: (n: string) => headers[n.toLowerCase()] ?? null },
      text: async () => JSON.stringify(body),
    };
  };
}

const resolver = (records: Record<string, string[][]>) => async (name: string) => {
  const r = records[name];
  if (!r) throw Object.assign(new Error("not found"), { code: "ENOTFOUND" });
  return r;
};

describe("DNS record", () => {
  it("parses the spec's record", () => {
    expect(parseDnsRecord("v=MAILPACT1; policy=https://acme.example/.well-known/mailpact.json")).toMatchObject({
      version: "MAILPACT1",
      policy: "https://acme.example/.well-known/mailpact.json",
    });
  });

  it("rejects wrong versions, HTTP policies and records without v= first", () => {
    expect(parseDnsRecord("v=MAILPACT2; policy=https://a.example/p.json")).toBeNull();
    expect(parseDnsRecord("v=MAILPACT1; policy=http://a.example/p.json")).toBeNull();
    expect(parseDnsRecord("policy=https://a.example/p.json; v=MAILPACT1")).toBeNull();
    expect(parseDnsRecord("v=spf1 -all")).toBeNull();
  });

  it("looks up _mailpact.<domain>, joining split TXT strings", async () => {
    const r = await lookupDnsRecord("acme.example", {
      resolveTxt: resolver({ "_mailpact.acme.example": [["v=MAILPACT1; policy=https://acme.example/", ".well-known/mailpact.json"], ["v=spf1 -all"]] }),
    });
    expect(r?.policy).toBe("https://acme.example/.well-known/mailpact.json");
    expect(await lookupDnsRecord("none.example", { resolveTxt: resolver({}) })).toBeNull();
    const two = await lookupDnsRecord("two.example", {
      resolveTxt: resolver({ "_mailpact.two.example": [["v=MAILPACT1; policy=https://a.example/1"], ["v=MAILPACT1; policy=https://a.example/2"]] }),
    });
    expect(two).toBeNull();
  });
});

describe("policy file", () => {
  it("validates the spec's policy", () => {
    expect(validatePolicy(specPolicy)).toEqual({ ok: true, errors: [] });
    expect(validatePolicy({ mailpact: "0.1", accepts_agent_mail: "yes", keys: "http://x.example/k" }).errors).toHaveLength(2);
  });

  it("only fetches over HTTPS and rejects invalid files", async () => {
    await expect(fetchPolicy("http://acme.example/.well-known/mailpact.json", { fetch: fakeFetch({}) })).rejects.toThrow(/HTTPS/);
    await expect(fetchPolicy("https://acme.example/p.json", { fetch: fakeFetch({ "https://acme.example/p.json": { nope: 1 } }) })).rejects.toThrow(/Invalid/);
  });

  it("stops reading a policy or keys file that is too big", async () => {
    let pulled = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(c) {
        pulled++;
        c.enqueue(new Uint8Array(16 * 1024).fill(32));
      },
    });
    const streaming = async () => ({ ok: true, status: 200, headers: { get: () => null }, text: async () => "", body: endless });
    await expect(fetchPolicy("https://big.example/p.json", { fetch: streaming })).rejects.toThrow(/larger than/);
    expect(pulled).toBeLessThan(10);
    const declared = async () => ({ ok: true, status: 200, headers: { get: (n: string) => (n === "content-length" ? "99999999" : null) }, text: async () => "{}" });
    await expect(fetchPolicy("https://big.example/p.json", { fetch: declared })).rejects.toThrow(/larger than/);
  });

  it("discovers and caches for at most 24 hours", async () => {
    let now = 0;
    const calls: string[] = [];
    const cache = new PolicyCache({
      now: () => now,
      resolveTxt: resolver({ "_mailpact.acme.example": [["v=MAILPACT1; policy=https://acme.example/.well-known/mailpact.json"]] }),
      fetch: fakeFetch({ "https://acme.example/.well-known/mailpact.json": specPolicy }, calls, { "cache-control": "max-age=999999" }),
    });
    expect((await cache.get("acme.example")).policy).toEqual(specPolicy);
    now = 23 * 3600 * 1000;
    await cache.get("ACME.example");
    expect(calls).toHaveLength(1);
    now = 24 * 3600 * 1000 + 1;
    await cache.get("acme.example");
    expect(calls).toHaveLength(2);
  });

  it("honors a shorter Cache-Control max-age", async () => {
    const r = await discover("acme.example", {
      now: 0,
      resolveTxt: resolver({ "_mailpact.acme.example": [["v=MAILPACT1; policy=https://acme.example/.well-known/mailpact.json"]] }),
      fetch: fakeFetch({ "https://acme.example/.well-known/mailpact.json": specPolicy }, [], { "cache-control": "public, max-age=60" }),
    });
    expect(r.expiresAt).toBe(60_000);
  });

  it("finds the sender's keys through the policy", async () => {
    const cache = new PolicyCache({
      resolveTxt: resolver({ "_mailpact.acme.example": [["v=MAILPACT1; policy=https://acme.example/.well-known/mailpact.json"]] }),
      fetch: fakeFetch({
        "https://acme.example/.well-known/mailpact.json": specPolicy,
        "https://acme.example/.well-known/mailpact-keys.json": publicKeys("acme.example"),
      }),
    });
    const keysFor = keysFromDiscovery(cache, {
      fetch: fakeFetch({ "https://acme.example/.well-known/mailpact-keys.json": publicKeys("acme.example") }),
    });
    expect(await keysFor("acme.example")).toEqual(publicKeys("acme.example"));
  });
});

describe("keys for send-only domains, and caching", () => {
  const keysUrl = "https://keys.provider.example/acme.json";
  it("reads a send-only DNS record (keys=, no policy) and treats the domain as not accepting agent mail", async () => {
    expect(parseDnsRecord(`v=MAILPACT1; keys=${keysUrl}`)).toMatchObject({ keys: keysUrl });
    expect(parseDnsRecord("v=MAILPACT1; keys=http://a.example/k.json")).toBeNull();
    expect(parseDnsRecord("v=MAILPACT1")).toBeNull();
    const cache = new PolicyCache({ resolveTxt: resolver({ "_mailpact.acme.example": [[`v=MAILPACT1; keys=${keysUrl}`]] }), fetch: fakeFetch({}) });
    const d = await cache.get("acme.example");
    expect(d.policy).toBeNull();
    expect(keysUrlFor(d)).toEqual({ url: keysUrl, source: "dns" });
    const keysFor = keysFromDiscovery(cache, { fetch: fakeFetch({ [keysUrl]: publicKeys("acme.example") }) });
    expect(await keysFor("acme.example")).toEqual(publicKeys("acme.example"));
  });

  it("falls back to /.well-known/mailpact-keys.json when there is no record at all", async () => {
    const cache = new PolicyCache({ resolveTxt: resolver({}), fetch: fakeFetch({}) });
    const found = keysFromDiscovery(cache, { fetch: fakeFetch({ "https://acme.example/.well-known/mailpact-keys.json": publicKeys("acme.example") }) });
    expect(await found("acme.example")).toEqual(publicKeys("acme.example"));
    const none = keysFromDiscovery(cache, { fetch: fakeFetch({}) });
    expect(await none("acme.example")).toBeNull();
  });

  it("refetches keys after at most an hour, so a revocation takes effect", async () => {
    let t = 0;
    const cache = new PolicyCache({ resolveTxt: resolver({}), fetch: fakeFetch({}), now: () => t });
    let served: unknown = publicKeys("acme.example");
    const keysFor = keysFromDiscovery(cache, { now: () => t, fetch: async (url) => fakeFetch({ [url]: served })(url) });
    expect((await keysFor("acme.example"))?.keys).toHaveLength(1);
    served = { mailpact: "0.1", keys: [], revoked: [publicKeys("acme.example").keys[0]!.kid] };
    t = 59 * 60 * 1000;
    expect((await keysFor("acme.example"))?.keys).toHaveLength(1);
    t = 61 * 60 * 1000;
    expect(await keysFor("acme.example")).toMatchObject({ keys: [], revoked: [publicKeys("acme.example").keys[0]!.kid] });
  });
});

describe("checkSend", () => {
  it("follows the receiver's policy", () => {
    expect(checkSend(null, "sam@smallfirm.example").mode).toBe("human");
    expect(checkSend(specPolicy, "scheduling@acme.example", { intentType: "schedule.propose" })).toMatchObject({ mode: "agent", requireSignature: true });
    expect(checkSend(specPolicy, "scheduling@acme.example", { intentType: "document.send" }).mode).toBe("human");
    expect(checkSend(specPolicy, "ceo@acme.example", { intentType: "schedule.propose" }).mode).toBe("human");
    expect(checkSend({ ...specPolicy, accepts_agent_mail: false }, "scheduling@acme.example").mode).toBe("human");
  });

  it("refuses stopped recipients and respects the daily rate limit", () => {
    const stop = new MemoryStopList();
    stop.add("Scheduling@acme.example");
    expect(checkSend(specPolicy, "scheduling@acme.example", { stopList: stop }).mode).toBe("refuse");

    let now = 0;
    const rl = new MemoryRateLimiter(() => now);
    const policy = { ...specPolicy, rate_limit: { per_sender_per_day: 2 } };
    const o = { rateLimiter: rl, sender: "scheduler@globex.example", intentType: "schedule.propose" };
    rl.record(o.sender, "acme.example");
    expect(checkSend(policy, "scheduling@acme.example", o).mode).toBe("agent");
    rl.record(o.sender, "acme.example");
    expect(checkSend(policy, "scheduling@acme.example", o).mode).toBe("refuse");
    now = 24 * 3600 * 1000 + 1;
    expect(checkSend(policy, "scheduling@acme.example", o).mode).toBe("agent");
  });
});
