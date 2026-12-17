/**
 * The Mailpact MCP server's http-api mailbox (mcp-server/src/mailbox/http-api.ts)
 * works against this service unchanged: the service implements provider contract v0.
 */
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, expect, it } from "vitest";
import { account, agentMessage, type Harness, harness, inbox } from "./helpers.js";

const adapterPath = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "mcp-server", "src", "mailbox", "http-api.ts");

let h: Harness;
afterEach(async () => {
  await h?.stop();
});

it("the MCP server's http-api mailbox sends, lists, reads and marks mail through the service", async () => {
  h = await harness();
  // Imported by path at run time so this package does not depend on the MCP server's build.
  const { HttpApiMailbox } = (await import(pathToFileURL(adapterPath).href)) as {
    HttpApiMailbox: new (o: { baseUrl: string; token: string }) => {
      send(raw: string, env: { from: string; to: string[] }): Promise<{ accepted: string[]; rejected: string[]; providerId?: string }>;
      list(o: { limit: number; unseenOnly: boolean }): Promise<{ id: string; from?: string; subject?: string; seen: boolean }[]>;
      fetchRaw(id: string): Promise<Uint8Array>;
      markSeen(id: string): Promise<void>;
    };
  };
  const key = await account(h, "owner@people.test");
  const a = await inbox(h, key, "sender");
  const b = await inbox(h, key, "receiver");
  const base = h.base.replace("127.0.0.1", "localhost");
  const mbA = new HttpApiMailbox({ baseUrl: base, token: a.token });
  const mbB = new HttpApiMailbox({ baseUrl: base, token: b.token });

  const m = await agentMessage({ from: a.address, to: [b.address], owner: "owner@people.test", subject: "Via the MCP adapter" });
  const sent = await mbA.send(m.raw, { from: a.address, to: [b.address] });
  expect(sent.accepted).toEqual([b.address]);
  expect(sent.providerId).toMatch(/^msg_/);

  const list = await mbB.list({ limit: 10, unseenOnly: true });
  expect(list).toHaveLength(1);
  expect(list[0]).toMatchObject({ from: a.address, subject: "Via the MCP adapter", seen: false });
  const raw = Buffer.from(await mbB.fetchRaw(list[0]!.id)).toString("latin1");
  expect(raw).toContain("Agent-of:");
  await mbB.markSeen(list[0]!.id);
  expect(await mbB.list({ limit: 10, unseenOnly: true })).toHaveLength(0);
});

it("the adapter reports held mail and reads the owner's disclosure-line setting", async () => {
  h = await harness();
  const { HttpApiMailbox } = (await import(pathToFileURL(adapterPath).href)) as {
    HttpApiMailbox: new (o: { baseUrl: string; token: string }) => {
      send(raw: string, env: { from: string; to: string[] }): Promise<{ accepted: string[]; rejected: string[]; held?: string[] }>;
      ownerSettings(): Promise<{ disclosureLine?: boolean }>;
    };
  };
  const key = await account(h, "owner@people.test");
  const a = await inbox(h, key, "sender");
  const base = h.base.replace("127.0.0.1", "localhost");
  const mb = new HttpApiMailbox({ baseUrl: base, token: a.token });
  expect(await mb.ownerSettings()).toEqual({ disclosureLine: true });
  await h.api("PUT", `/v0/inboxes/${a.id}/settings`, { key, body: { hold_outgoing: true, disclosure_line: false } });
  const fresh = new HttpApiMailbox({ baseUrl: base, token: a.token });
  expect(await fresh.ownerSettings()).toEqual({ disclosureLine: false });
  const m = await agentMessage({ from: a.address, to: ["pat@outside.test"], owner: "owner@people.test" });
  const r = await fresh.send(m.raw, { from: a.address, to: ["pat@outside.test"] });
  expect(r.held).toEqual(["pat@outside.test"]);
  expect(r.accepted).toEqual([]);
});
