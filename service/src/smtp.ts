/**
 * Inbound SMTP: the server other mail servers connect to (the MX). It only
 * accepts mail for inboxes that exist, and never relays: nobody can use it
 * to send mail onward. Agents send through the HTTP API instead.
 */
import { SMTPServer } from "smtp-server";
import type { MailService } from "./service.js";

export function createSmtpServer(svc: MailService): SMTPServer {
  const cfg = svc.cfg;
  return new SMTPServer({
    name: cfg.mailHost,
    banner: `${cfg.serviceName} inbound (prototype)`,
    authOptional: true,
    disabledCommands: ["AUTH"],
    // STARTTLS needs a real certificate; add key/cert options in production (see README).
    hideSTARTTLS: true,
    size: cfg.limits.maxMessageBytes,
    rejectOversized: true,
    logger: false,
    onRcptTo(address, session, callback) {
      const refusal = svc.checkRecipient(address.address, session.envelope.mailFrom ? session.envelope.mailFrom.address : "");
      if (refusal) return callback(Object.assign(new Error(refusal.message), { responseCode: refusal.code }));
      callback();
    },
    onData(stream, session, callback) {
      const chunks: Buffer[] = [];
      stream.on("data", (c: Buffer) => chunks.push(c));
      stream.on("end", () => {
        if (stream.sizeExceeded) return callback(Object.assign(new Error("Message too large"), { responseCode: 552 }));
        const mailFrom = session.envelope.mailFrom ? session.envelope.mailFrom.address : "";
        svc
          .receive(Buffer.concat(chunks), {
            ip: session.remoteAddress,
            helo: session.hostNameAppearsAs ?? "",
            mailFrom,
            rcpts: session.envelope.rcptTo.map((r) => r.address),
          })
          .then(
            (r) => (r.delivered.length ? callback(null, "Delivered") : callback(Object.assign(new Error("Not delivered"), { responseCode: 450 }))),
            (e: Error) => callback(Object.assign(new Error(`Temporary failure: ${e.message}`), { responseCode: 451 })),
          );
      });
    },
  });
}
