/**
 * Incoming mail on Cloudflare: Email Routing hands each message to the
 * Worker's email() handler, which passes it, unchanged, to the service's
 * POST /v0/inbound/raw. No Cloudflare types here, so it is tested on Node.
 *
 * Outcomes, as the sending mail server sees them:
 *   delivered (2xx)                       -> accepted
 *   definite no (4xx: unknown inbox ...)  -> permanent rejection, with the reason
 *   daily limit (429), errors             -> temporary failure; the sender retries later
 */

/** The sender's IP and host name from the Received header Cloudflare added (the first one). */
export function connectionInfo(raw: Uint8Array): { ip: string; helo: string } {
  const head = new TextDecoder("latin1").decode(raw.slice(0, 32768));
  const m = /^Received:[ \t]*([^]*?)\r?\n(?![ \t])/im.exec(head);
  if (!m) return { ip: "", helo: "" };
  const received = m[1]!.replace(/\s+/g, " ");
  const helo = /\bfrom ([A-Za-z0-9.\-_[\]:]+)/i.exec(received)?.[1] ?? "";
  const ip =
    /\[(?:IPv6:)?([0-9a-fA-F:.]+)\]/.exec(received)?.[1] ??
    /\(([0-9]{1,3}(?:\.[0-9]{1,3}){3}|[0-9a-fA-F:]+:[0-9a-fA-F:.]+)\)/.exec(received)?.[1] ??
    "";
  return { ip, helo: helo.replace(/^\[|\]$/g, "") };
}

/** The parts of Cloudflare's ForwardableEmailMessage we use. */
export interface IncomingEmail {
  readonly from: string;
  readonly to: string;
  readonly raw: ReadableStream<Uint8Array>;
  readonly rawSize: number;
  setReject(reason: string): void;
}

export async function handleEmail(
  message: IncomingEmail,
  secret: string,
  call: (req: Request) => Promise<Response>,
  maxBytes: number,
  allow?: (senderIp: string) => Promise<boolean>,
): Promise<void> {
  if (message.rawSize > maxBytes) {
    message.setReject(`Message too large (limit ${maxBytes} bytes)`);
    return;
  }
  const raw = new Uint8Array(await new Response(message.raw).arrayBuffer());
  const { ip, helo } = connectionInfo(raw);
  // Throwing makes Cloudflare answer "try again later", so a real sender's mail is delayed, not lost.
  if (allow && !(await allow(ip))) throw new Error("Too much mail from your server right now; try again later");
  const res = await call(
    new Request("https://service.internal/v0/inbound/raw", {
      method: "POST",
      headers: {
        authorization: `Bearer ${secret}`,
        "content-type": "message/rfc822",
        "x-envelope-from": message.from ?? "",
        "x-envelope-to": message.to,
        ...(ip ? { "x-remote-ip": ip } : {}),
        ...(helo ? { "x-remote-helo": helo } : {}),
      },
      body: raw,
    }),
  );
  if (res.ok) return;
  let reason = `Not delivered (${res.status})`;
  try {
    reason = ((await res.json()) as { error?: { message?: string } })?.error?.message ?? reason;
  } catch {
    // keep the generic reason
  }
  if (res.status >= 400 && res.status < 500 && res.status !== 429 && res.status !== 408) {
    message.setReject(reason);
    return;
  }
  // Throwing makes Cloudflare answer with a temporary failure, so the sender retries later.
  throw new Error(`Service unavailable: ${reason}`);
}
