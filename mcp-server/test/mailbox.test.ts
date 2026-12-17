import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DirectoryMailbox, HttpApiMailbox, prepareConfig } from "../src/index.js";

describe("DirectoryMailbox", () => {
  it("refuses ids that point outside the inbox", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mp-dir-"));
    const mb = new DirectoryMailbox({ inbox: join(dir, "in"), outbox: join(dir, "out") });
    await expect(mb.fetchRaw("../secret.eml")).rejects.toThrow();
    await expect(mb.fetchRaw("notes.txt")).rejects.toThrow();
  });
});

describe("HttpApiMailbox", () => {
  it("speaks the v0 provider contract", async () => {
    const calls: { url: string; method: string; auth: string | null; body?: string }[] = [];
    const fetch = (async (url: string, init: RequestInit = {}) => {
      const headers = new Headers(init.headers as Record<string, string>);
      calls.push({ url, method: init.method ?? "GET", auth: headers.get("authorization"), ...(init.body ? { body: String(init.body) } : {}) });
      if (url.endsWith("/v0/messages") && init.method === "POST") return new Response(JSON.stringify({ accepted: ["b@x.example"], rejected: [], id: "m1", message_ids: { "b@x.example": "<new1@x.example>" } }));
      if (url.includes("/v0/messages?")) return new Response(JSON.stringify({ messages: [{ id: 7, from: "b@x.example", subject: "hi", seen: false }] }));
      if (url.endsWith("/v0/messages/7/raw")) return new Response("Subject: hi\r\n\r\nbody");
      if (url.endsWith("/v0/messages/7/seen")) return new Response(null, { status: 204 });
      return new Response("no", { status: 404 });
    }) as typeof globalThis.fetch;
    const mb = new HttpApiMailbox({ baseUrl: "https://api.mail.example/", token: "t0k", fetch });
    const sent = await mb.send("Subject: hi\r\n\r\nbody", { from: "a@x.example", to: ["b@x.example"] });
    expect(sent).toEqual({ accepted: ["b@x.example"], rejected: [], providerId: "m1", messageIds: { "b@x.example": "<new1@x.example>" } });
    expect(JSON.parse(calls[0]!.body!).raw).toBe(Buffer.from("Subject: hi\r\n\r\nbody").toString("base64"));
    expect(calls[0]!.auth).toBe("Bearer t0k");
    expect((await mb.list({ limit: 5, unseenOnly: true }))[0]).toMatchObject({ id: "7", seen: false });
    expect(new TextDecoder().decode(await mb.fetchRaw("7"))).toContain("body");
    await mb.markSeen("7");
    expect(calls.map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual([
      "POST /v0/messages",
      "GET /v0/messages",
      "GET /v0/messages/7/raw",
      "POST /v0/messages/7/seen",
    ]);
  });

  it("reads the provider's own limits from /v0/me", async () => {
    const me = { owner_confirmed: false, send_only_to: ["o@x.example"], usage: { sent: 1, limit: 5, resets_at: "2026-12-18T00:00:00.000Z" } };
    const fetch = (async (url: string) => (url.endsWith("/v0/me") ? new Response(JSON.stringify(me)) : new Response("no", { status: 404 }))) as typeof globalThis.fetch;
    const mb = new HttpApiMailbox({ baseUrl: "https://api.mail.example", token: "t", fetch });
    expect(await mb.providerStatus()).toEqual({ ownerConfirmed: false, sendOnlyTo: ["o@x.example"], sentToday: 1, dailyLimit: 5, resetsAt: "2026-12-18T00:00:00.000Z" });
    const none = new HttpApiMailbox({ baseUrl: "https://api.mail.example", token: "t", fetch: (async () => new Response("no", { status: 404 })) as typeof globalThis.fetch });
    expect(await none.providerStatus()).toBeUndefined();
  });

  it("requires HTTPS except on localhost", () => {
    expect(() => new HttpApiMailbox({ baseUrl: "http://api.mail.example", token: "t" })).toThrow(/HTTPS/);
    expect(() => new HttpApiMailbox({ baseUrl: "http://localhost:8080", token: "t" })).not.toThrow();
  });
});

describe("config", () => {
  it("reads secrets from the environment and rejects bad configs", () => {
    process.env.TEST_MP_TOKEN = "secret";
    const c = prepareConfig(
      { address: "any-name@my-own-domain.example", principals: ["me@my-own-domain.example"], mailbox: { type: "http-api", baseUrl: "https://api.mail.example", token: { env: "TEST_MP_TOKEN" } } },
      "/tmp",
    );
    expect(c.address).toBe("any-name@my-own-domain.example");
    expect(() => prepareConfig({ address: "nope", principals: [], mailbox: { type: "directory", inbox: "a", outbox: "b" } }, "/tmp")).toThrow(/address/);
    expect(() =>
      prepareConfig({ address: "a@b.example", principals: ["c@b.example"], signingKey: JSON.stringify({ kty: "OKP", crv: "Ed25519", x: "abc", kid: "k" }), mailbox: { type: "directory", inbox: "a", outbox: "b" } }, "/tmp"),
    ).toThrow(/PRIVATE/);
  });
});
