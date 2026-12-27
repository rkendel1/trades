/**
 * A resilient WebSocket: reconnects with exponential backoff and jitter, treats silence as a failure (no message
 * within `silenceMs`, heartbeats included, closes and reconnects), and re-subscribes on every connection.
 * Uses the platform WebSocket (Node 22+): no dependency.
 */
import type { StreamStats } from "./adapter.js";
import { log } from "./log.js";

export interface SocketOptions {
  name: string;
  url: string;
  /** Messages to send after each (re)connection. */
  subscribe: () => unknown[];
  onMessage: (data: string, receivedAt: number) => void;
  /** Called after a reconnection, before messages flow again: catch up on what was missed. */
  onReconnect?: (downtimeMs: number) => void;
  silenceMs?: number;
  minBackoffMs?: number;
  maxBackoffMs?: number;
}

export class ResilientSocket {
  private ws: WebSocket | null = null;
  private closed = false;
  private attempt = 0;
  private silenceTimer: ReturnType<typeof setTimeout> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private disconnectedAt: number | null = null;
  private everConnected = false;
  readonly state: StreamStats = { connected: false, reconnects: 0, detail: "connecting" };

  constructor(private readonly o: SocketOptions) {
    this.open();
  }

  private open() {
    if (this.closed) return;
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.o.url);
    } catch (e) {
      this.scheduleRetry(`cannot open: ${(e as Error).message}`);
      return;
    }
    this.ws = ws;
    ws.onopen = () => {
      this.attempt = 0;
      this.state.connected = true;
      this.state.detail = "connected";
      for (const m of this.o.subscribe()) ws.send(JSON.stringify(m));
      log("info", "stream.connected", { stream: this.o.name, reconnects: this.state.reconnects });
      if (this.everConnected && this.disconnectedAt !== null) this.o.onReconnect?.(Date.now() - this.disconnectedAt);
      this.everConnected = true;
      this.disconnectedAt = null;
      this.armSilence();
    };
    ws.onmessage = (e) => {
      if (this.ws !== ws) return; // an abandoned connection: its late messages are not ours to process
      const now = Date.now();
      this.state.lastMessageAt = now;
      this.armSilence();
      try {
        this.o.onMessage(typeof e.data === "string" ? e.data : String(e.data), now);
      } catch (err) {
        log("error", "stream.parse_failed", { stream: this.o.name, error: (err as Error).message });
      }
    };
    ws.onerror = () => {
      /* onclose follows */
    };
    ws.onclose = (e) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.state.connected = false;
      if (this.disconnectedAt === null) this.disconnectedAt = Date.now();
      if (this.silenceTimer) clearTimeout(this.silenceTimer);
      if (!this.closed) this.scheduleRetry(`closed (code ${e.code})`);
    };
  }

  private armSilence() {
    if (this.silenceTimer) clearTimeout(this.silenceTimer);
    this.silenceTimer = setTimeout(() => {
      log("warn", "stream.silent", { stream: this.o.name, silenceMs: this.o.silenceMs ?? 15_000 });
      // A silent peer may be dead or half-open: it will never answer a closing handshake, so do not wait for one.
      // Abandon this connection now (its late events are ignored) and reconnect.
      const dead = this.ws;
      this.ws = null;
      this.state.connected = false;
      if (this.disconnectedAt === null) this.disconnectedAt = Date.now();
      try {
        dead?.close();
      } catch {
        /* already closing */
      }
      if (!this.closed) this.scheduleRetry("no messages within the silence limit");
    }, this.o.silenceMs ?? 15_000);
  }

  private scheduleRetry(why: string) {
    const min = this.o.minBackoffMs ?? 500;
    const max = this.o.maxBackoffMs ?? 30_000;
    const delay = Math.min(max, min * 2 ** this.attempt) * (0.5 + Math.random() / 2);
    this.attempt++;
    this.state.reconnects++;
    this.state.detail = `${why}; retrying in ${Math.round(delay)} ms`;
    log("warn", "stream.reconnecting", { stream: this.o.name, why, delayMs: Math.round(delay), attempt: this.attempt });
    this.retryTimer = setTimeout(() => this.open(), delay);
  }

  /** For tests and operations: drop the connection as a network failure would. */
  dropForTest() {
    this.ws?.close();
  }

  close() {
    this.closed = true;
    if (this.silenceTimer) clearTimeout(this.silenceTimer);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.ws?.close();
    this.state.connected = false;
    this.state.detail = "closed";
  }
}
