import type pg from "pg";
import type { Logger } from "pino";

export interface Subscriber {
  /** New events may exist for the run: read past your last sequence number. */
  wake: () => void;
  /** The hub is closing: end the response. */
  end: () => void;
}

export interface StreamHubOptions {
  /** A dedicated connection, outside the pool: LISTEN holds it for the life of the process. */
  connect: () => pg.Client;
  log: Logger;
  maxClients: number;
  onListening?: (up: boolean) => void;
  onClients?: (n: number) => void;
}

/**
 * Fans Postgres NOTIFY out to open SSE streams. One LISTEN connection per process; a notification only says
 * "run N changed", and each stream reads the new events itself, so a missed notification is caught up by the next.
 * After a reconnect every stream is woken, so nothing sent while the listener was down is lost.
 */
export class StreamHub {
  private readonly subs = new Map<number, Set<Subscriber>>();
  private client: pg.Client | undefined;
  private clients = 0;
  private closed = false;
  private retryMs = 500;
  private retry: NodeJS.Timeout | undefined;

  constructor(private readonly o: StreamHubOptions) {}

  get listening() {
    return this.client !== undefined;
  }

  async start(): Promise<void> {
    await this.listen();
  }

  private async listen(): Promise<void> {
    if (this.closed) return;
    const c = this.o.connect();
    let dropped = false;
    const drop = (err?: unknown) => {
      if (dropped) return;
      dropped = true;
      if (err) this.o.log.warn({ err }, "event listener connection lost");
      if (this.client === c) this.client = undefined;
      this.o.onListening?.(false);
      c.end().catch(() => {});
      if (!this.closed) {
        this.retry = setTimeout(() => void this.listen(), this.retryMs);
        this.retry.unref();
        this.retryMs = Math.min(this.retryMs * 2, 30_000);
      }
    };
    c.on("notification", (m) => {
      const runId = Number(m.payload);
      if (Number.isSafeInteger(runId)) this.wake(runId);
    });
    c.on("error", drop);
    c.on("end", () => drop());
    try {
      await c.connect();
      await c.query("LISTEN run_events");
      if (this.closed) return void c.end().catch(() => {});
      this.client = c;
      this.retryMs = 500;
      this.o.onListening?.(true);
      for (const set of this.subs.values()) for (const s of set) s.wake();
    } catch (err) {
      drop(err);
    }
  }

  /** Reserves a stream slot; false when the process is at its limit (the route answers 503). */
  tryAcquire(): boolean {
    if (this.closed || this.clients >= this.o.maxClients) return false;
    this.o.onClients?.(++this.clients);
    return true;
  }

  release(): void {
    this.o.onClients?.(--this.clients);
  }

  subscribe(runId: number, sub: Subscriber): () => void {
    let set = this.subs.get(runId);
    if (!set) this.subs.set(runId, (set = new Set()));
    set.add(sub);
    return () => {
      set.delete(sub);
      if (set.size === 0) this.subs.delete(runId);
    };
  }

  wake(runId: number): void {
    for (const s of this.subs.get(runId) ?? []) s.wake();
  }

  /** Ends every open stream (so server.close can finish) and the LISTEN connection. */
  async close(): Promise<void> {
    this.closed = true;
    clearTimeout(this.retry);
    for (const set of [...this.subs.values()]) for (const s of [...set]) s.end();
    const c = this.client;
    this.client = undefined;
    await c?.end();
  }
}

/** One Server-Sent Events frame. `id` is the event's sequence number, so a reconnect resumes with Last-Event-ID. */
export const sseFrame = (e: { seq: number; type: string }) => `id: ${e.seq}\nevent: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`;
