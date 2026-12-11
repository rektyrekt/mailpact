/**
 * The small slice of SQLite the store needs, so the same store code runs on
 * Node's built-in node:sqlite (a file on disk) and on a Cloudflare Durable
 * Object's SQLite storage (the free cloud deployment).
 */
export type SqlValue = string | number | bigint | null | Uint8Array;
export type Row = Record<string, unknown>;

export interface SqlStatement {
  get(...params: SqlValue[]): Row | undefined;
  all(...params: SqlValue[]): Row[];
  run(...params: SqlValue[]): { changes: number | bigint };
}

export interface SqlDb {
  exec(sql: string): void;
  prepare(sql: string): SqlStatement;
  close?(): void;
}
