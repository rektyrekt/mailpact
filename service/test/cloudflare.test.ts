/**
 * The runtime-neutral pieces of the Cloudflare Worker build, tested on Node:
 * the SMTP client over web streams, DNS over HTTPS, and the email handler.
 */
import { connect as tcpConnect } from "node:net";
import { Duplex } from "node:stream";
import { SMTPServer } from "smtp-server";
import { afterEach, describe, expect, it } from "vitest";
import { dohResolver, txtChunks } from "../src/doh.js";
import { SocketSmtpTransport, dataBlock } from "../src/smtp-client.js";
import { connectionInfo, forwardToOperator, handleEmail } from "../src/worker-email.js";

let server: SMTPServer | undefined;
afterEach(async () => {
  await new Promise<void>((ok) => (server ? server.close(() => ok()) : ok()));
  server = undefined;
});

function streamSocket(host: string, port: number) {
  const s = tcpConnect(port, host);
  const web = Duplex.toWeb(s) as unknown as { readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array> };
  return { readable: web.readable, writable: web.writable, close: () => s.destroy() };
}

describe("SMTP client over web streams", () => {
  it("logs in, refuses unknown recipients, and hands the message over byte for byte", async () => {
    const got: { from?: string; to: string[]; data: Buffer; user?: string } = { to: [], data: Buffer.alloc(0) };
    server = new SMTPServer({
      authOptional: false,
      allowInsecureAuth: true,
      disabledCommands: ["STARTTLS"],
      onAuth(auth, _s, cb) {
        got.user = auth.username;
        cb(auth.username === "resend" && auth.password === "re_key" ? null : new Error("bad"), { user: auth.username });
      },
      onMailFrom(a, _s, cb) {
        got.from = a.address;
        cb();
      },
      onRcptTo(a, _s, cb) {
        if (a.address.startsWith("nobody")) return cb(Object.assign(new Error("no such user"), { responseCode: 550 }));
        got.to.push(a.address);
        cb();
      },
      onData(stream, _s, cb) {
        const chunks: Buffer[] = [];
        stream.on("data", (c: Buffer) => chunks.push(c));
        stream.on("end", () => {
          got.data = Buffer.concat(chunks);
          cb();
        });
      },
    });
    await new Promise<void>((ok) => server!.listen(0, "127.0.0.1", () => ok()));
    const port = (server.server.address() as { port: number }).port;
    const t = new SocketSmtpTransport({ host: "127.0.0.1", port, user: "resend", password: "re_key", ehloName: "api.agents.test", connect: streamSocket, timeoutMs: 5000 });
    const raw = Buffer.from("DKIM-Signature: v=1; a=rsa-sha256; d=agents.test\r\nFrom: a@agents.test\r\nTo: b@elsewhere.test\r\nSubject: hi\r\n\r\n.leading dot\r\nline two\r\n", "latin1");
    const r = await t.deliver(raw, "a@agents.test", ["b@elsewhere.test", "nobody@elsewhere.test"]);
    expect(r).toEqual({ accepted: ["b@elsewhere.test"], rejected: ["nobody@elsewhere.test"] });
    expect(got.user).toBe("resend");
    expect(got.from).toBe("a@agents.test");
    expect(got.data.toString("latin1")).toBe(raw.toString("latin1"));

    const bad = new SocketSmtpTransport({ host: "127.0.0.1", port, user: "resend", password: "wrong", ehloName: "x", connect: streamSocket, timeoutMs: 5000 });
    await expect(bad.deliver(raw, "a@agents.test", ["b@elsewhere.test"])).rejects.toThrow(/AUTH refused: 535/);
  });

  it("dot-stuffs and ends the DATA block", () => {
    expect(Buffer.from(dataBlock(Buffer.from(".a\nb\r\n.."))).toString()).toBe("..a\r\nb\r\n...\r\n.\r\n");
  });
});

describe("DNS over HTTPS", () => {
  it("answers like node:dns", async () => {
    const answers: Record<string, unknown> = {
      "TXT x.test": { Status: 0, Answer: [{ type: 16, data: '"v=DKIM1; k=rsa; p=AB" "CD"' }, { type: 5, data: "alias." }] },
      "MX x.test": { Status: 0, Answer: [{ type: 15, data: "10 mx.x.test." }] },
      "A none.test": { Status: 3 },
      "A empty.test": { Status: 0 },
    };
    const fakeFetch = (async (url: string) => {
      const u = new URL(url);
      return Response.json(answers[`${u.searchParams.get("type")} ${u.searchParams.get("name")}`] ?? { Status: 2 });
    }) as unknown as typeof fetch;
    const r = dohResolver(fakeFetch);
    expect(await r("x.test", "TXT")).toEqual([["v=DKIM1; k=rsa; p=AB", "CD"]]);
    expect(await r("x.test", "MX")).toEqual([{ priority: 10, exchange: "mx.x.test" }]);
    await expect(r("none.test", "A")).rejects.toMatchObject({ code: "ENOTFOUND" });
    await expect(r("empty.test", "A")).rejects.toMatchObject({ code: "ENODATA" });
    expect(txtChunks('"a\\"b" "c\\059"')).toEqual(['a"b', "c;"]);
  });
});

describe("Cloudflare email handler", () => {
  const raw = "Received: from mail-wm1-f45.google.com (mail-wm1-f45.google.com [209.85.128.45])\r\n\tby mx.cloudflare.net\r\nFrom: p@gmail.com\r\n\r\nhi\r\n";
  const msg = (to: string) => {
    const m = {
      from: "p@gmail.com",
      to,
      raw: new Response(raw).body!,
      rawSize: raw.length,
      rejected: "",
      setReject(r: string) {
        m.rejected = r;
      },
    };
    return m;
  };

  it("reads the sender's IP and HELO from Cloudflare's Received header", () => {
    expect(connectionInfo(Buffer.from(raw))).toEqual({ ip: "209.85.128.45", helo: "mail-wm1-f45.google.com" });
    expect(connectionInfo(Buffer.from("From: x\r\n\r\n"))).toEqual({ ip: "", helo: "" });
  });

  it("passes mail on with the envelope, rejects for good on a definite no, and retries later otherwise", async () => {
    let seen: Request | undefined;
    const ok = msg("a@agents.test");
    await handleEmail(ok, "s3cret", async (req) => ((seen = req), Response.json({ delivered: ["a@agents.test"] })), 1e6);
    expect(seen!.headers.get("x-envelope-to")).toBe("a@agents.test");
    expect(seen!.headers.get("x-remote-ip")).toBe("209.85.128.45");
    expect(seen!.headers.get("authorization")).toBe("Bearer s3cret");
    expect(await seen!.text()).toBe(raw);
    expect(ok.rejected).toBe("");

    const no = msg("nobody@agents.test");
    await handleEmail(no, "s", async () => Response.json({ error: { message: "No such mailbox here" } }, { status: 422 }), 1e6);
    expect(no.rejected).toBe("No such mailbox here");

    await expect(handleEmail(msg("a@agents.test"), "s", async () => Response.json({ error: { message: "later" } }, { status: 429 }), 1e6)).rejects.toThrow(/later/);
    const big = msg("a@agents.test");
    await handleEmail(big, "s", async () => new Response(null), 10);
    expect(big.rejected).toMatch(/too large/);
  });

  it("forwards stored abuse@ and postmaster@ mail to the operator, and nothing else", async () => {
    const sent: string[] = [];
    const fwd = (to: string, fail = false) => Object.assign(msg(to), { forward: async (r: string) => { if (fail) throw new Error("unverified"); sent.push(`${to}>${r}`); } });
    expect(await forwardToOperator(fwd("Abuse@agents.test"), "op@example.org", "agents.test")).toBe(true);
    expect(await forwardToOperator(fwd("postmaster@agents.test"), "op@example.org", "agents.test")).toBe(true);
    expect(await forwardToOperator(fwd("a@agents.test"), "op@example.org", "agents.test")).toBe(false);
    expect(await forwardToOperator(fwd("abuse@agents.test"), undefined, "agents.test")).toBe(false);
    expect(await forwardToOperator(fwd("abuse@agents.test", true), "op@example.org", "agents.test")).toBe(false);
    expect(sent).toEqual(["Abuse@agents.test>op@example.org", "postmaster@agents.test>op@example.org"]);
  });
});
