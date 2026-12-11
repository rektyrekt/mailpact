/**
 * A small SMTP client over web-standard streams, for runtimes without
 * nodemailer (the Cloudflare Worker opens the socket with cloudflare:sockets).
 * It hands the message over byte for byte, so our DKIM signature and the
 * Mailpact headers arrive as signed.
 *
 * Supports what a sending relay needs: implicit TLS (port 465, done by the
 * socket), EHLO, AUTH PLAIN, MAIL FROM, RCPT TO, DATA.
 */
import type { OutboundResult, OutboundTransport } from "./transport.js";

export interface StreamSocket {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
  close(): unknown;
}

export interface SocketSmtpOptions {
  host: string;
  port: number;
  user?: string;
  password?: string;
  /** Name we give in EHLO (our mail host). */
  ehloName: string;
  /** Opens the connection (TLS already on for port 465). */
  connect(host: string, port: number): StreamSocket;
  /** Give up on a silent server after this many ms (default 30 s). */
  timeoutMs?: number;
}

export class SmtpError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

class Conversation {
  private buf = "";
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private readonly writer: WritableStreamDefaultWriter<Uint8Array>;
  private readonly dec = new TextDecoder("latin1");
  constructor(
    private readonly sock: StreamSocket,
    private readonly timeoutMs: number,
  ) {
    this.reader = sock.readable.getReader();
    this.writer = sock.writable.getWriter();
  }

  async reply(): Promise<{ code: number; text: string }> {
    const lines: string[] = [];
    for (;;) {
      const nl = this.buf.indexOf("\n");
      if (nl >= 0) {
        const line = this.buf.slice(0, nl).replace(/\r$/, "");
        this.buf = this.buf.slice(nl + 1);
        lines.push(line);
        if (/^\d{3}(?: |$)/.test(line)) return { code: parseInt(line.slice(0, 3), 10), text: lines.map((l) => l.slice(4)).join(" ") };
        if (!/^\d{3}-/.test(line)) throw new SmtpError(0, `Unexpected reply from the mail relay: ${line.slice(0, 200)}`);
        continue;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_, fail) => {
        timer = setTimeout(() => fail(new SmtpError(0, "The mail relay stopped answering")), this.timeoutMs);
      });
      const r = await Promise.race([this.reader.read(), timeout]).finally(() => clearTimeout(timer));
      if (r.done) throw new SmtpError(0, "The mail relay closed the connection");
      this.buf += this.dec.decode(r.value, { stream: true });
      if (this.buf.length > 64 * 1024) throw new SmtpError(0, "The mail relay's reply is too long");
    }
  }

  async write(data: string | Uint8Array): Promise<void> {
    await this.writer.write(typeof data === "string" ? latin1(data) : data);
  }

  async command(line: string, ok: number[]): Promise<{ code: number; text: string }> {
    await this.write(`${line}\r\n`);
    const r = await this.reply();
    if (!ok.includes(r.code)) throw new SmtpError(r.code, `${line.split(" ")[0]} refused: ${r.code} ${r.text}`);
    return r;
  }

  async close(): Promise<void> {
    try {
      this.writer.releaseLock();
      this.reader.releaseLock();
    } catch {
      // already released
    }
    try {
      await this.sock.close();
    } catch {
      // already closed
    }
  }
}

function latin1(s: string): Uint8Array {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
  return out;
}

/** CRLF line ends, leading dots doubled, and the closing dot line (RFC 5321 section 4.5.2). */
export function dataBlock(raw: Uint8Array): Uint8Array {
  const out: number[] = [];
  let lineStart = true;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i]!;
    if (lineStart && c === 0x2e) out.push(0x2e);
    if (c === 0x0a && (i === 0 || raw[i - 1] !== 0x0d)) out.push(0x0d);
    out.push(c);
    lineStart = c === 0x0a;
  }
  if (!lineStart) out.push(0x0d, 0x0a);
  out.push(0x2e, 0x0d, 0x0a);
  return Uint8Array.from(out);
}

export class SocketSmtpTransport implements OutboundTransport {
  readonly kind = "relay";
  constructor(private readonly opts: SocketSmtpOptions) {}

  async deliver(raw: Buffer, from: string, to: string[]): Promise<OutboundResult> {
    const c = new Conversation(this.opts.connect(this.opts.host, this.opts.port), this.opts.timeoutMs ?? 30_000);
    try {
      const hello = await c.reply();
      if (hello.code !== 220) throw new SmtpError(hello.code, `The mail relay is not ready: ${hello.code} ${hello.text}`);
      await c.command(`EHLO ${this.opts.ehloName}`, [250]);
      if (this.opts.user !== undefined) {
        const plain = btoa(`\0${this.opts.user}\0${this.opts.password ?? ""}`);
        await c.command(`AUTH PLAIN ${plain}`, [235]);
      }
      await c.command(`MAIL FROM:<${from}>`, [250]);
      const accepted: string[] = [];
      const rejected: string[] = [];
      for (const r of to) {
        await c.write(`RCPT TO:<${r}>\r\n`);
        const res = await c.reply();
        (res.code === 250 || res.code === 251 ? accepted : rejected).push(r);
      }
      if (!accepted.length) {
        await c.command("RSET", [250]).catch(() => {});
      } else {
        await c.command("DATA", [354]);
        await c.write(dataBlock(raw));
        const done = await c.reply();
        if (done.code !== 250) throw new SmtpError(done.code, `The mail relay refused the message: ${done.code} ${done.text}`);
      }
      await c.write("QUIT\r\n").catch(() => {});
      return { accepted, rejected };
    } finally {
      await c.close();
    }
  }
}
