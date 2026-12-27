/**
 * Batching and backpressure between the streams and the application.
 *
 *  - Quotes coalesce: only the latest per instrument and stream waits to be sent (what decisions and fills use).
 *    The number replaced is counted, never hidden.
 *  - Trades and statuses queue in order, up to `maxQueue`. Past it the oldest are dropped, counted and logged as
 *    a data-quality event: the bars they would have built will be visibly thin, not silently wrong.
 *  - One batch in flight at a time. A retryable failure (network, CONFLICT) keeps the batch and backs off; a
 *    non-retryable one is logged with its error and dropped.
 *  - An empty batch is still sent every `idleFlushMs`: the application closes bars and revalues on time.
 */
import type { IngestEvent } from "./adapter.js";
import { log } from "./log.js";

export interface SinkStats {
  queued: number;
  sent: number;
  batches: number;
  coalescedQuotes: number;
  droppedTrades: number;
  failures: number;
  lastFlushAt?: number;
  lastResult?: unknown;
}

export interface SinkOptions {
  flushMs?: number;
  idleFlushMs?: number;
  maxBatch?: number;
  maxQueue?: number;
}

export const isRetryable = (e: unknown) => {
  const x = e as { code?: string; retryable?: boolean; name?: string } | null;
  return !!x && (x.retryable === true || x.code === "CONFLICT" || x.code === "UNAVAILABLE" || x.name === "TypeError" /* fetch: network */ || x.code === "ECONNREFUSED");
};

export class IngestSink {
  private quotes = new Map<string, IngestEvent>();
  private queue: IngestEvent[] = [];
  private inflight: IngestEvent[] | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private backoffUntil = 0;
  private backoff = 500;
  readonly stats: SinkStats = { queued: 0, sent: 0, batches: 0, coalescedQuotes: 0, droppedTrades: 0, failures: 0 };

  constructor(
    private readonly send: (events: IngestEvent[]) => Promise<unknown>,
    private readonly o: SinkOptions = {},
  ) {}

  push(events: IngestEvent[]) {
    for (const e of events) {
      if (e.kind === "quote") {
        const k = `${e.instrumentKey}|${e.stream}`;
        if (this.quotes.has(k)) this.stats.coalescedQuotes++;
        this.quotes.set(k, e);
      } else {
        this.queue.push(e);
      }
    }
    const max = this.o.maxQueue ?? 20_000;
    if (this.queue.length > max) {
      const drop = this.queue.length - max;
      this.queue.splice(0, drop);
      this.stats.droppedTrades += drop;
      log("warn", "backpressure.dropped", { dropped: drop, totalDropped: this.stats.droppedTrades });
    }
    this.stats.queued = this.queue.length + this.quotes.size;
  }

  start() {
    const tick = this.o.flushMs ?? 1_000;
    this.timer = setInterval(() => void this.flush(), tick);
  }

  async flush(force = false) {
    if (this.inflight) return;
    const now = Date.now();
    if (!force && now < this.backoffUntil) return;
    const idle = this.o.idleFlushMs ?? 5_000;
    if (!force && !this.queue.length && !this.quotes.size && this.stats.lastFlushAt && now - this.stats.lastFlushAt < idle) return;
    const maxBatch = this.o.maxBatch ?? 500;
    const batch = [...this.queue.splice(0, maxBatch), ...this.quotes.values()];
    this.quotes.clear();
    this.inflight = batch;
    try {
      this.stats.lastResult = await this.send(batch);
      this.stats.sent += batch.length;
      this.stats.batches++;
      this.stats.lastFlushAt = Date.now();
      this.backoff = 500;
    } catch (e) {
      this.stats.failures++;
      const err = e as { code?: string; message?: string };
      if (isRetryable(e)) {
        // Put the batch back in front, in order; newer quotes that arrived meanwhile win.
        const trades = batch.filter((x) => x.kind !== "quote");
        this.queue.unshift(...trades);
        for (const q of batch.filter((x) => x.kind === "quote")) {
          const k = `${q.instrumentKey}|${q.stream}`;
          if (!this.quotes.has(k)) this.quotes.set(k, q);
        }
        this.backoffUntil = Date.now() + this.backoff;
        this.backoff = Math.min(30_000, this.backoff * 2);
        log("warn", "ingest.retry", { code: err.code, message: err.message, events: batch.length, backoffMs: this.backoff });
      } else {
        log("error", "ingest.rejected", { code: err.code, message: err.message, events: batch.length });
      }
    } finally {
      this.inflight = null;
      this.stats.queued = this.queue.length + this.quotes.size;
    }
  }

  async stop() {
    if (this.timer) clearInterval(this.timer);
    for (let i = 0; i < 5 && (this.queue.length || this.quotes.size); i++) await this.flush(true);
  }
}
