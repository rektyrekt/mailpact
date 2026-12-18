import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CreateMessageRequestSchema, ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { JWK } from "jose";
import { buildKeysFile, dkimHeadersToSign, parseEntity } from "mailpact";
import { DirectoryMailbox, StateStore, createMailpactServer, prepareConfig, type MailpactConfig } from "../src/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const keys = JSON.parse(readFileSync(join(here, "..", "..", "lib", "typescript", "test", "fixtures", "example-private-keys.json"), "utf8")) as Record<string, JWK>;

export type Domain = "acme.example" | "globex.example";

export function publicKeys(domain: Domain) {
  const { d: _d, ...pub } = keys[domain]!;
  return buildKeysFile([pub]);
}

/** Policies: alice@acme and bob@globex accept agent mail; people.example has no Mailpact record. */
const policies: Record<string, unknown> = {
  "acme.example": {
    mailpact: "0.1",
    accepts_agent_mail: true,
    addresses: { "alice@acme.example": ["schedule.*", "info.*", "mailpact.*", "com.acme.*"] },
    default: "human",
    require: ["mailpact-signature"],
    keys: "https://acme.example/.well-known/mailpact-keys.json",
  },
  "globex.example": {
    mailpact: "0.1",
    accepts_agent_mail: true,
    addresses: { "bob@globex.example": ["schedule.*", "info.*", "mailpact.*", "invoice.*", "document.*"] },
    default: "human",
    rate_limit: { per_sender_per_day: 3 },
    require: ["mailpact-signature"],
    keys: "https://globex.example/.well-known/mailpact-keys.json",
  },
};

export async function resolveTxt(name: string): Promise<string[][]> {
  const m = /^_mailpact\.(.+)$/.exec(name);
  if (m && policies[m[1]!]) return [[`v=MAILPACT1; policy=https://${m[1]}/.well-known/mailpact.json`]];
  throw Object.assign(new Error("not found"), { code: "ENOTFOUND" });
}

export async function fakeFetch(url: string) {
  const u = new URL(url);
  let body: unknown;
  if (u.pathname === "/.well-known/mailpact.json") body = policies[u.hostname];
  if (u.pathname === "/.well-known/mailpact-keys.json") body = publicKeys(u.hostname as Domain);
  return {
    ok: body !== undefined,
    status: body !== undefined ? 200 : 404,
    headers: { get: () => null },
    text: async () => JSON.stringify(body),
  };
}

export interface Agent {
  address: string;
  dir: string;
  inbox: string;
  outbox: string;
  state: StateStore;
  client: Client;
  call(name: string, args?: Record<string, unknown>): Promise<{ data: any; isError: boolean }>;
}

export interface AgentOptions {
  address: string;
  domain: Domain;
  config?: Partial<MailpactConfig>;
  /** Client can ask the person: answer with this. */
  elicit?: (message: string) => boolean;
  /** Client model's answer to the consistency question. */
  sample?: () => string;
  now?: () => number;
  /** Pretend provider features: the owner's settings, and holding every send for the owner's OK. */
  provider?: { disclosureLine?: boolean; hold?: boolean; status?: Record<string, unknown>; newIds?: boolean };
  approveCommand?: string;
}

export async function makeAgent(o: AgentOptions): Promise<Agent> {
  const dir = mkdtempSync(join(tmpdir(), "mailpact-mcp-"));
  const inbox = join(dir, "inbox");
  const outbox = join(dir, "outbox");
  const jwk = keys[o.domain]!;
  const config = prepareConfig(
    {
      address: o.address,
      name: `${o.address.split("@")[0]} agent`,
      principals: [{ name: "Dana Ruiz", address: `dana@${o.domain}` }],
      signingKey: JSON.stringify(jwk),
      mailbox: { type: "directory", inbox, outbox },
      receiving: { authservId: `mx.${o.domain}` },
      ...o.config,
    },
    dir,
  );
  const state = new StateStore(config.stateDir, o.now);
  const mailbox = new DirectoryMailbox({ inbox, outbox });
  if (o.provider) {
    const p = o.provider;
    Object.assign(mailbox, {
      ownerSettings: async () => (p.disclosureLine === undefined ? {} : { disclosureLine: p.disclosureLine }),
      ...(p.status ? { providerStatus: async () => p.status } : {}),
      ...(p.newIds
        ? {
            send: async (raw: string, env: { from: string; to: string[] }) => {
              const r = await DirectoryMailbox.prototype.send.call(mailbox, raw, env);
              return { ...r, messageIds: Object.fromEntries(env.to.map((t) => [t, `<new-${t}@provider.test>`])) };
            },
          }
        : {}),
      ...(p.hold ? { send: async (_raw: string, env: { to: string[] }) => ({ accepted: [], rejected: [], held: env.to }) } : {}),
    });
  }
  const server = createMailpactServer(config, {
    mailbox,
    state,
    resolveTxt,
    fetch: fakeFetch,
    resolveMx: async () => [{ exchange: `mx.${o.domain}`, priority: 10 }],
    ...(o.now ? { now: o.now } : {}),
    ...(o.approveCommand ? { approveCommand: o.approveCommand } : {}),
    pollIntervalMs: 100,
  });
  const capabilities: Record<string, object> = {};
  if (o.elicit) capabilities.elicitation = {};
  if (o.sample) capabilities.sampling = {};
  const client = new Client({ name: "test", version: "0" }, { capabilities });
  if (o.elicit) {
    const answer = o.elicit;
    client.setRequestHandler(ElicitRequestSchema, async (req) => ({ action: "accept", content: { approve: answer(String(req.params.message)) } }));
  }
  if (o.sample) {
    const answer = o.sample;
    client.setRequestHandler(CreateMessageRequestSchema, async () => ({ role: "assistant", model: "test", content: { type: "text", text: answer() } }));
  }
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  return {
    address: o.address,
    dir,
    inbox,
    outbox,
    state,
    client,
    async call(name, args = {}) {
      const r = (await client.callTool({ name, arguments: args })) as { content: { type: string; text: string }[]; isError?: boolean };
      const text = r.content[0]?.text ?? "";
      let data: any = text;
      try {
        data = JSON.parse(text);
      } catch {
        /* plain text */
      }
      return { data, isError: Boolean(r.isError) };
    },
  };
}

/**
 * Play the receiving mail server: move every message in `from`'s outbox to
 * `to`'s inbox, adding a DKIM-Signature covering the Mailpact headers and the
 * receiver's own Authentication-Results (as a real MX would after checking).
 */
export function deliver(from: Agent, to: Agent, opts: { dkimPass?: boolean } = {}): string[] {
  const ids: string[] = [];
  const fromDomain = from.address.split("@")[1]!;
  const toDomain = to.address.split("@")[1]!;
  mkdirSync(to.inbox, { recursive: true });
  if (!existsSync(from.outbox)) return ids;
  for (const name of readdirSync(from.outbox).sort()) {
    const raw = readFileSync(join(from.outbox, name), "latin1");
    const names = dkimHeadersToSign(parseEntity(raw).headers);
    const pass = opts.dkimPass ?? true;
    const stamped =
      `Authentication-Results: mx.${toDomain}; dkim=${pass ? "pass" : "fail"} header.d=${fromDomain}; spf=pass; dmarc=${pass ? "pass" : "fail"} header.from=${fromDomain}\r\n` +
      `DKIM-Signature: v=1; a=ed25519-sha256; d=${fromDomain}; s=sel; h=${names.join(":")}; bh=x; b=x\r\n` +
      raw;
    writeFileSync(join(to.inbox, name), stamped, "latin1");
    unlinkSync(join(from.outbox, name));
    ids.push(name);
  }
  return ids;
}

/** Put a hand-written message in an agent's inbox, stamped by its own mail server. */
export function receiveRaw(to: Agent, name: string, raw: string, fromDomain: string): string {
  mkdirSync(to.inbox, { recursive: true });
  const toDomain = to.address.split("@")[1]!;
  writeFileSync(join(to.inbox, name), `Authentication-Results: mx.${toDomain}; dkim=pass header.d=${fromDomain}; spf=pass; dmarc=pass header.from=${fromDomain}\r\n${raw}`, "latin1");
  return name;
}

export function outboxFiles(a: Agent): string[] {
  return existsSync(a.outbox) ? readdirSync(a.outbox) : [];
}
