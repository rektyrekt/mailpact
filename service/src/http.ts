/**
 * The HTTP API on Node: a plain node:http server around the web-standard
 * handler in api.ts.
 */
import { type IncomingMessage, type Server, createServer } from "node:http";
import { Readable } from "node:stream";
import { createHandler } from "./api.js";
import type { MailService } from "./service.js";

export function createApi(svc: MailService): Server {
  const handle = createHandler(svc);
  return createServer(async (req, res) => {
    const fwd = svc.cfg.trustProxy ? String(req.headers["x-forwarded-for"] ?? "").split(",")[0]?.trim() : "";
    const ip = fwd || req.socket.remoteAddress || "unknown";
    try {
      const out = await handle(toRequest(req), { ip });
      res.writeHead(out.status, Object.fromEntries(out.headers));
      res.end(Buffer.from(await out.arrayBuffer()));
    } catch (e) {
      console.error(e);
      res.writeHead(500).end();
    }
  });
}

function toRequest(req: IncomingMessage): Request {
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (Array.isArray(v)) for (const x of v) headers.append(k, x);
    else if (v !== undefined) headers.set(k, v);
  }
  const method = req.method ?? "GET";
  const hasBody = method !== "GET" && method !== "HEAD";
  // The Host header picks which site answers (the API or the web inbox); it changes nothing else.
  const host = /^[a-z0-9.-]+(:\d+)?$/i.test(req.headers.host ?? "") ? req.headers.host! : "localhost";
  return new Request(new URL(req.url ?? "/", `http://${host}`), {
    method,
    headers,
    ...(hasBody ? { body: Readable.toWeb(req) as ReadableStream, duplex: "half" } : {}),
  } as RequestInit);
}
