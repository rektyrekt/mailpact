/**
 * Node-only pieces: the SQLite file on disk and the default outbound
 * transport. The Cloudflare Worker build never imports this file.
 */
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ServiceConfig } from "./config.js";
import { Store } from "./db.js";
import { type DomainMailProvider, MailService } from "./service.js";
import type { SqlDb } from "./sql.js";
import { type OutboundTransport, makeTransport } from "./transport.js";

export function openSqliteFile(path: string): SqlDb {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
  return db as unknown as SqlDb;
}

/** The service with Node defaults: <dataDir>/service.db and the configured outbound transport. */
export function nodeService(cfg: ServiceConfig, opts: { store?: Store; transport?: OutboundTransport; domainProvider?: DomainMailProvider } = {}): MailService {
  return new MailService(cfg, {
    ...(opts.domainProvider ? { domainProvider: opts.domainProvider } : {}),
    store: opts.store ?? new Store(openSqliteFile(join(cfg.dataDir, "service.db"))),
    transport: opts.transport ?? makeTransport(cfg.outbound, cfg.dataDir),
  });
}
