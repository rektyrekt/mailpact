/**
 * The deploy script (deploy/free/setup.mjs) against pretend Cloudflare,
 * Resend, DNS and service APIs, so its steps are checked without any
 * account. The real APIs are only reached by the "Deploy free service"
 * workflow.
 */
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const here = fileURLToPath(new URL(".", import.meta.url));
const DOMAIN = "carrierbots.com";

interface Rec { id: string; type: string; name: string; content: string; priority?: number }
const state = {
  zones: [] as { id: string; name: string; status: string; name_servers: string[] }[],
  nameserversChanged: false,
  dns: [] as Rec[],
  routing: { enabled: false, catchAll: undefined as unknown },
  resend: [] as { id: string; name: string; status: string; tracking?: unknown }[],
  invites: 0,
  invitesMailedTo: undefined as string | undefined,
  subdomain: "" as string,
};
let n = 0;
const id = () => `id${++n}`;

function handle(method: string, url: URL, body: any): [number, unknown] {
  const p = url.pathname;
  const ok = (result: unknown) => [200, { success: true, result }] as [number, unknown];
  // Cloudflare
  if (p === "/cf/user/tokens/verify") return ok({ status: "active" });
  if (p === "/cf/accounts") return ok([{ id: "acct1", name: "Test account" }]);
  if (p === "/cf/accounts/acct1/workers/subdomain") {
    if (method === "PUT") state.subdomain = body.subdomain;
    return state.subdomain ? ok({ subdomain: state.subdomain }) : [404, { success: false, errors: [{ code: 10007, message: "no subdomain" }] }];
  }
  if (p === "/cf/zones" && method === "GET") return ok(state.zones.filter((z) => z.name === url.searchParams.get("name")));
  if (p === "/cf/zones" && method === "POST") {
    const z = { id: id(), name: body.name, status: "pending", name_servers: ["ada.ns.cloudflare.com", "bob.ns.cloudflare.com"] };
    state.zones.push(z);
    return ok(z);
  }
  let m = /^\/cf\/zones\/([^/]+)(\/.*)?$/.exec(p);
  if (m) {
    const z = state.zones.find((x) => x.id === m![1])!;
    const rest = m[2] ?? "";
    if (rest === "") return ok(z);
    if (rest === "/activation_check") {
      if (state.nameserversChanged) z.status = "active";
      return ok({ id: z.id });
    }
    if (rest === "/dns_records" && method === "GET") return ok(state.dns.filter((r) => r.type === url.searchParams.get("type") && r.name === url.searchParams.get("name")));
    if (rest === "/dns_records" && method === "POST") {
      state.dns.push({ id: id(), type: body.type, name: body.name, content: body.content, priority: body.priority });
      return ok({});
    }
    const d = /^\/dns_records\/(.+)$/.exec(rest);
    if (d && method === "PUT") {
      Object.assign(state.dns.find((r) => r.id === d[1])!, { content: body.content, priority: body.priority });
      return ok({});
    }
    if (d && method === "DELETE") {
      state.dns = state.dns.filter((r) => r.id !== d[1]);
      return ok({});
    }
    if (rest === "/email/routing" && method === "GET") return ok({ enabled: state.routing.enabled });
    if (rest === "/email/routing/dns" && method === "POST") {
      state.routing.enabled = true;
      for (const [i, host] of ["route1.mx.cloudflare.net", "route2.mx.cloudflare.net"].entries()) state.dns.push({ id: id(), type: "MX", name: DOMAIN, content: host, priority: i + 1 });
      return ok({ enabled: true });
    }
    if (rest === "/email/routing/rules/catch_all") {
      state.routing.catchAll = body;
      return ok(body);
    }
  }
  // Resend
  if (p === "/resend/domains" && method === "GET") return [200, { data: state.resend }];
  if (p === "/resend/domains" && method === "POST") {
    const d = { id: id(), name: body.name, status: "not_started" };
    state.resend.push(d);
    return [200, d];
  }
  m = /^\/resend\/domains\/([^/]+)(\/verify)?$/.exec(p);
  if (m) {
    const d = state.resend.find((x) => x.id === m![1])!;
    if (method === "PATCH") d.tracking = body;
    if (m[2]) d.status = "verified";
    return [200, { ...d, records: [
      { record: "DKIM", type: "TXT", name: "resend._domainkey", value: "p=RESENDKEY" },
      { record: "SPF", type: "MX", name: "send", value: "feedback-smtp.us-east-1.amazonses.com", priority: 10 },
      { record: "SPF", type: "TXT", name: "send", value: "v=spf1 include:amazonses.com ~all" },
    ] }];
  }
  // The deployed service
  if (p === "/svc/") return [200, { domain: DOMAIN }];
  if (p === "/svc/healthz") return [200, { ok: true }];
  if (p.startsWith("/svc/v0/policy/")) return [200, {}];
  if (p === "/svc/v0/admin/dns") return [200, { records: [
    { type: "MX", name: DOMAIN, value: "api.carrierbots.com", priority: 10 },
    { type: "TXT", name: DOMAIN, value: "v=spf1 mx -all" },
    { type: "TXT", name: `mps1._domainkey.${DOMAIN}`, value: "v=DKIM1; k=rsa; p=OURKEY" },
    { type: "TXT", name: `_dmarc.${DOMAIN}`, value: "v=DMARC1; p=none" },
    { type: "TXT", name: `_mailpact.${DOMAIN}`, value: "v=mailpact1; policy=https://api.carrierbots.com/v0/policy/x/mailpact.json" },
  ] }];
  if (p === "/svc/v0/admin/invites") {
    state.invites += body.count;
    state.invitesMailedTo = body.email_to;
    return [201, body.email_to ? { count: body.count } : { invites: Array.from({ length: body.count }, (_, i) => `mps_invite_test${i}`) }];
  }
  if (p === "/svc/v0/admin/invites/revoke") return [200, { revoked: state.invites }];
  // DNS over HTTPS, answered from the pretend Cloudflare DNS
  if (p === "/doh") {
    const name = url.searchParams.get("name");
    const type = url.searchParams.get("type");
    return [200, { Status: 0, Answer: state.dns.filter((r) => r.name === name && r.type === type).map((r) => ({ data: r.type === "MX" ? `${r.priority} ${r.content}.` : r.content })) }];
  }
  return [404, { success: false, errors: [{ code: 404, message: `no route ${method} ${p}` }] }];
}

let server: Server;
let base = "";
let dir = "";
beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "mps-setup-"));
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      if (req.url!.startsWith("/svc/v0/admin") && req.headers.authorization?.length !== 50) {
        res.writeHead(401).end("{}");
        return;
      }
      const [status, out] = handle(req.method!, new URL(req.url!, "http://x"), raw ? JSON.parse(raw) : undefined);
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(out));
    });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", () => ok()));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterAll(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

function setup(args: string[], env: Record<string, string> = {}): Promise<{ code: number; out: string; summary: string }> {
  const summary = join(dir, `summary-${++n}.md`);
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [join(here, "../deploy/free/setup.mjs"), ...args],
      {
        env: {
          PATH: process.env.PATH,
          CLOUDFLARE_API_TOKEN: "cf-test-token",
          RESEND_API_KEY: "re_test",
          SETUP_TEST_CLOUDFLARE_API: `${base}/cf`,
          SETUP_TEST_RESEND_API: `${base}/resend`,
          SETUP_TEST_API_URL: `${base}/svc`,
          SETUP_TEST_DOH: `${base}/doh`,
          SETUP_TEST_POLL_MS: "60",
          SETUP_TEST_WRANGLER: join(here, "fixtures/fake-wrangler.mjs"),
          FAKE_WRANGLER_LOG: join(dir, "wrangler.log"),
          FAKE_WRANGLER_SECRETS: join(dir, "secrets.json"),
          GITHUB_STEP_SUMMARY: summary,
          WAIT_MINUTES: "0",
          ...env,
        },
      },
      (err, stdout, stderr) => resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, out: stdout + stderr, summary: existsSync(summary) ? readFileSync(summary, "utf8") : "" }),
    );
  });
}
const wranglerCalls = () => (existsSync(join(dir, "wrangler.log")) ? readFileSync(join(dir, "wrangler.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);

describe("deploy script (setup.mjs)", () => {
  it("stops with a clear message when a key is missing", async () => {
    const r = await setup(["deploy"], { CLOUDFLARE_API_TOKEN: "" });
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/CLOUDFLARE_API_TOKEN/);
    expect(state.zones).toHaveLength(0);
  });

  it("first run: adds the domain and shows the nameservers to set", async () => {
    const r = await setup(["deploy"]);
    expect(r.code, r.out).toBe(0);
    expect(state.zones).toHaveLength(1);
    expect(r.summary).toContain("ada.ns.cloudflare.com");
    expect(r.summary).toContain("Next step");
    expect(wranglerCalls()).toHaveLength(0);
  });

  it("second run: waits for Cloudflare, then sets up everything and checks it live", async () => {
    state.nameserversChanged = true;
    const r = await setup(["deploy"], { WAIT_MINUTES: "1" });
    expect(r.code, r.out).toBe(0);
    expect(state.zones[0]!.status).toBe("active");
    // Sending goes through Cloudflare (Resend refuses free domains), so Resend is not touched
    expect(state.resend).toHaveLength(0);
    // A new account gets its workers.dev subdomain, which deploys need
    expect(state.subdomain).toMatch(/^mailpact-[0-9a-f]{8}$/);
    // Worker deployed with its secrets in one step, including a new DKIM key
    const [deploy] = wranglerCalls();
    expect(deploy.args[0]).toBe("deploy");
    expect(Object.keys(deploy.secrets).sort()).toEqual(["MPS_ADMIN_SECRET", "MPS_DKIM_PRIVATE_KEY", "MPS_INBOUND_SECRET"]);
    expect(deploy.secrets.MPS_DKIM_PRIVATE_KEY).toMatch(/BEGIN PRIVATE KEY/);
    // Receiving: Email Routing on, all addresses to the Worker
    expect(state.routing.catchAll).toMatchObject({ enabled: true, actions: [{ type: "worker", value: ["mailpact-service"] }] });
    // Our records: DKIM, DMARC, discovery; Cloudflare's MX stays the only MX
    expect(state.dns.some((d) => d.name === `mps1._domainkey.${DOMAIN}` && d.content.includes("OURKEY"))).toBe(true);
    expect(state.dns.some((d) => d.name === `_dmarc.${DOMAIN}`)).toBe(true);
    expect(state.dns.some((d) => d.name === `_mailpact.${DOMAIN}`)).toBe(true);
    expect(state.dns.filter((d) => d.type === "MX" && d.name === DOMAIN).every((d) => d.content.includes("cloudflare"))).toBe(true);
    expect(r.summary).toContain("Everything is live");
    expect(r.summary).not.toContain("❌");
  });

  it("running deploy again changes nothing and keeps the DKIM key", async () => {
    writeFileSync(join(dir, "secrets.json"), JSON.stringify(["MPS_RELAY_PASSWORD", "MPS_INBOUND_SECRET", "MPS_ADMIN_SECRET", "MPS_DKIM_PRIVATE_KEY"]));
    const before = state.dns.length;
    const r = await setup(["deploy"]);
    expect(r.code, r.out).toBe(0);
    expect(state.dns.length).toBe(before);
    const second = wranglerCalls()[1];
    expect(Object.keys(second.secrets)).not.toContain("MPS_DKIM_PRIVATE_KEY");
  });

  it("never prints invite codes: it needs OPERATOR_EMAIL and emails them", async () => {
    const none = await setup(["invite", "2"]);
    expect(none.code).toBe(1);
    expect(none.out).toContain("OPERATOR_EMAIL");
    const inv = await setup(["invite", "2", "batch 1"], { OPERATOR_EMAIL: "op@people.test" });
    expect(inv.code, inv.out).toBe(0);
    expect(state.invitesMailedTo).toBe("op@people.test");
    expect(inv.out).not.toContain("mps_invite_");
    expect(inv.out).not.toContain("op@people.test");
    const rev = await setup(["revoke-invites"]);
    expect(rev.code, rev.out).toBe(0);
    expect(rev.out).toContain("2 unused invite code(s) stopped working");
  });

  it("reports status", async () => {
    const st = await setup(["status"]);
    expect(st.code, st.out).toBe(0);
    expect(st.summary).toContain("Email Routing: on");
    expect(st.summary).toContain("✅ API answers");
  });
});
