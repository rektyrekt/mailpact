/**
 * A tiny Mailpact mail service that runs on your own computer, in memory, for trying the
 * example agents (and for CI) without an account anywhere. It speaks the same HTTP API as
 * a real service like CarrierBots (provider contract v0), but mail only travels between
 * its own inboxes and nothing leaves the machine.
 *
 * What it pretends: a real service DKIM-signs outgoing mail and the receiving server checks
 * DKIM/SPF/DMARC. Here both ends are this one process, so it writes the result those checks
 * would give (an Authentication-Results header naming itself) and a stand-in DKIM-Signature
 * listing the signed headers. The Mailpact parts (the signed intent, its checks) are real.
 */
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { buildKeysFile, domainOf, parseMessage } from "mailpact";

export async function startLocalService({ domain = "agents.test", port = 0 } = {}) {
  const authservId = `mx.${domain}`;
  const inboxes = new Map(); // token -> { address, owner_email, messages: [] }
  const publicKeys = []; // public JWKs published for the domain
  let seq = 0;

  function deliver(from, to, raw) {
    const target = [...inboxes.values()].find((i) => i.address === to.toLowerCase());
    if (!target) return false;
    // Drop any Authentication-Results that claims to be ours, then add our own verdict.
    const cleaned = raw.replace(new RegExp(`^Authentication-Results: ${authservId.replace(/\./g, "\\.")};[^\\r\\n]*(\\r\\n[ \\t][^\\r\\n]*)*\\r\\n`, "gmi"), "");
    const head = cleaned.split(/\r?\n\r?\n/, 1)[0];
    const names = [...new Set([...head.matchAll(/^([A-Za-z0-9-]+):/gm)].map((m) => m[1]))];
    const d = domainOf(from);
    const stored =
      `Authentication-Results: ${authservId}; dkim=pass header.d=${d}; spf=pass smtp.mailfrom=${d}; dmarc=pass header.from=${d}\r\n` +
      `DKIM-Signature: v=1; a=ed25519-sha256; d=${d}; s=local; h=${names.join(":")}; bh=local; b=local\r\n` +
      cleaned;
    const msg = parseMessage(stored);
    target.messages.unshift({ id: `m${++seq}`, from: msg.from?.address, subject: msg.subject, date: msg.date, seen: false, raw: stored });
    return true;
  }

  const server = createServer(async (req, res) => {
    const send = (status, body) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const url = new URL(req.url, "http://local");
    const keysPath = /^\/v0\/policy\/([^/]+)\/mailpact-keys\.json$/.exec(url.pathname);
    if (req.method === "GET" && keysPath) return keysPath[1] === domain ? send(200, buildKeysFile(publicKeys)) : send(404, { error: { message: "unknown domain" } });
    const inbox = inboxes.get((req.headers.authorization ?? "").replace(/^Bearer /, ""));
    if (!inbox) return send(401, { error: { message: "bad token" } });
    let body = "";
    for await (const chunk of req) body += chunk;
    const json = body ? JSON.parse(body) : {};
    const one = /^\/v0\/messages\/([^/]+)\/(raw|seen)$/.exec(url.pathname);
    if (req.method === "GET" && url.pathname === "/v0/me") return send(200, { address: inbox.address, owner_email: inbox.owner_email, authserv_id: authservId });
    if (req.method === "POST" && url.pathname === "/v0/messages") {
      if (json.from !== inbox.address) return send(403, { error: { message: "from must be this inbox" } });
      const raw = Buffer.from(json.raw, "base64").toString("binary");
      const accepted = json.to.filter((t) => deliver(inbox.address, t, raw));
      return send(200, { accepted, rejected: json.to.filter((t) => !accepted.includes(t)) });
    }
    if (req.method === "GET" && url.pathname === "/v0/messages") {
      const unseen = url.searchParams.get("unseen") === "true";
      return send(200, { messages: inbox.messages.filter((m) => !unseen || !m.seen).map(({ raw, ...m }) => m) });
    }
    const m = one && inbox.messages.find((x) => x.id === one[1]);
    if (one && !m) return send(404, { error: { message: "no such message" } });
    if (req.method === "GET" && one?.[2] === "raw") {
      res.writeHead(200, { "content-type": "message/rfc822" });
      return res.end(Buffer.from(m.raw, "binary"));
    }
    if (req.method === "POST" && one?.[2] === "seen") {
      m.seen = true;
      res.writeHead(204);
      return res.end();
    }
    send(404, { error: { message: "not found" } });
  });
  await new Promise((r) => server.listen(port, "127.0.0.1", r));
  const api = `http://127.0.0.1:${server.address().port}`;
  return {
    api,
    authservId,
    /** Make an inbox; returns its token. */
    addInbox(name, ownerEmail) {
      const token = `local_${randomBytes(12).toString("hex")}`;
      inboxes.set(token, { address: `${name}@${domain}`.toLowerCase(), owner_email: ownerEmail, messages: [] });
      return token;
    },
    /** Publish an agent's public signing key for the domain (a real service does this with your account key). */
    publishKey(publicJwk) {
      publicKeys.push(publicJwk);
    },
    close: () => new Promise((r) => server.close(r)),
  };
}
