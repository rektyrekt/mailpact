import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { signUpWithService, solveChallenge } from "../src/service-signup.js";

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

describe("agent self-signup client", () => {
  it("solves challenges", () => {
    const nonce = solveChallenge("abc", 10);
    expect(zeroBits(createHash("sha256").update(`abc:${nonce}`).digest())).toBeGreaterThanOrEqual(10);
  });

  it("signs up with a service: solves the puzzle, sends only the PUBLIC key, returns the token", async () => {
    let posted: any;
    const fakeFetch = (async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      if (path === "/v0/agent-signup/challenge") return new Response(JSON.stringify({ challenge: "ch-1", difficulty: 8 }));
      posted = JSON.parse(String(init!.body));
      const ok = zeroBits(createHash("sha256").update(`${posted.challenge}:${posted.nonce}`).digest()) >= 8;
      if (!ok) return new Response(JSON.stringify({ error: { message: "bad pow" } }), { status: 400 });
      return new Response(
        JSON.stringify({ address: "helper@agents.test", token: "mps_inbox_x", owner_email: "owner@people.test", owner_confirmed: false, claim_expires_at: "2026-12-12T00:00:00Z", authserv_id: "mx.agents.test", restrictions: {} }),
        { status: 201 },
      );
    }) as typeof fetch;
    const r = await signUpWithService({ serviceUrl: "https://api.agents.test/", ownerEmail: "owner@people.test", localPart: "helper", fetch: fakeFetch });
    expect(r).toMatchObject({ address: "helper@agents.test", token: "mps_inbox_x", authservId: "mx.agents.test", baseUrl: "https://api.agents.test", ownerConfirmed: false });
    expect(posted.owner_email).toBe("owner@people.test");
    expect(posted.signing_keys[0].d).toBeUndefined();
    expect(posted.signing_keys[0].kid).toBe(r.privateJwk.kid);
    expect(r.privateJwk.d).toBeTruthy();
  });

  it("refuses plain-HTTP services other than localhost", async () => {
    await expect(signUpWithService({ serviceUrl: "http://api.agents.test", ownerEmail: "o@p.test", localPart: "x" })).rejects.toThrow(/HTTPS/);
  });
});
