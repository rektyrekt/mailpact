import type { Server } from "node:http";
import type { SMTPServer } from "smtp-server";
import type { ServiceConfig } from "./config.js";
import { createApi } from "./http.js";
import type { MailService } from "./service.js";
import { nodeService } from "./node.js";
import { createSmtpServer } from "./smtp.js";

export interface Running {
  service: MailService;
  http: Server;
  smtp: SMTPServer;
  httpPort: number;
  smtpPort: number;
  stop(): Promise<void>;
}

/** Start the HTTP API and the inbound SMTP server. Port 0 picks a free port (tests). */
export async function startService(cfg: ServiceConfig, service: MailService = nodeService(cfg)): Promise<Running> {
  const http = createApi(service);
  const smtp = createSmtpServer(service);
  await new Promise<void>((ok, fail) => http.once("error", fail).listen(cfg.httpPort, cfg.listenHost, () => ok()));
  await new Promise<void>((ok, fail) => {
    smtp.once("error", fail);
    smtp.listen(cfg.smtpPort, cfg.listenHost, () => ok());
  });
  // Webhook calls: a timer that wakes when the next one is due.
  let timer: ReturnType<typeof setTimeout> | undefined;
  let due = Infinity;
  let running = false;
  const wake = (at: number) => {
    if (at >= due) return;
    due = at;
    clearTimeout(timer);
    timer = setTimeout(async () => {
      due = Infinity;
      // One delivery round at a time, so no event is sent twice.
      if (running) return void wake(Date.now() + 1000);
      running = true;
      try {
        const next = await service.deliverWebhooks();
        if (next !== undefined) wake(Math.max(next, Date.now() + 1000));
      } catch (e) {
        console.error(e);
      } finally {
        running = false;
      }
    }, Math.max(0, at - Date.now()));
    timer.unref?.();
  };
  if (!service.onWebhookDue) service.onWebhookDue = wake;
  const pending = service.store.nextDeliveryAt();
  if (pending !== undefined) wake(pending);
  const httpPort = (http.address() as { port: number }).port;
  const smtpPort = (smtp.server.address() as { port: number }).port;
  return {
    service,
    http,
    smtp,
    httpPort,
    smtpPort,
    async stop() {
      clearTimeout(timer);
      await new Promise<void>((ok) => http.close(() => ok()));
      await new Promise<void>((ok) => smtp.close(() => ok()));
      service.close();
    },
  };
}
