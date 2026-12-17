// Just enough of the Cloudflare runtime's types for worker.ts (no extra dependency).
declare module "cloudflare:workers" {
  export class DurableObject<Env = unknown> {
    protected ctx: DurableObjectState;
    protected env: Env;
    constructor(ctx: DurableObjectState, env: Env);
  }
  export interface SqlCursor extends Iterable<Record<string, unknown>> {
    toArray(): Record<string, unknown>[];
    readonly rowsWritten: number;
  }
  export interface DurableObjectState {
    storage: {
      sql: { exec(query: string, ...bindings: unknown[]): SqlCursor };
      getAlarm(): Promise<number | null>;
      setAlarm(at: number | Date): Promise<void>;
    };
    waitUntil(p: Promise<unknown>): void;
    blockConcurrencyWhile<T>(fn: () => Promise<T>): Promise<T>;
  }
}
declare module "cloudflare:sockets" {
  export function connect(
    address: { hostname: string; port: number },
    options?: { secureTransport?: "off" | "on" | "starttls"; allowHalfOpen?: boolean },
  ): { readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array>; close(): Promise<void>; opened: Promise<unknown> };
}
declare module "cloudflare:email" {
  export class EmailMessage {
    constructor(from: string, to: string, raw: ReadableStream | string);
    readonly from: string;
    readonly to: string;
  }
}
