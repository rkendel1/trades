/**
 * The provider adapter contract. An adapter declares what it can actually do, at runtime, given its configuration
 * (no key: no authenticated capability). The engine never assumes a capability an adapter did not declare.
 * Adapters are additive: a new venue is a new file in gateway/adapters/, not a change to the trading engine.
 */
import type { AssetClass, Instrument, MarketEvent } from "../shared/types.js";

export const CAPABILITIES = [
  "marketDiscovery",
  "instrumentDiscovery",
  "historical",
  "live",
  "trades",
  "orderBook",
  "quotes",
  "balances",
  "positions",
  "submit",
  "cancel",
  "orderStatus",
  "executions",
] as const;
export type Capability = (typeof CAPABILITIES)[number];
export type Capabilities = Record<Capability, boolean>;

/** An instrument as the app's instruments.upsert expects it (shared Instrument + provenance). */
export type DiscoveredInstrument = Omit<Instrument, "id"> & { key: string; provider: string; raw: string };

/** Events as market.ingest accepts them (normalized, with the raw payload). */
export interface IngestEvent {
  kind: "quote" | "trade" | "status";
  provider: string;
  instrumentKey: string;
  stream: string;
  sequence?: number;
  /** The provider's sequence numbers count every message of this stream: a jump is a gap. */
  contiguous?: boolean;
  providerEventId?: string;
  eventTime: number;
  receivedAt: number;
  quote?: MarketEvent["quote"];
  trade?: MarketEvent["trade"];
  status?: MarketEvent["status"];
  raw: string;
}

export interface HistoryBar {
  start: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface StreamStats {
  connected: boolean;
  reconnects: number;
  lastMessageAt?: number;
  lastHeartbeatAt?: number;
  detail: string;
}

export interface StreamHandle {
  stats(): StreamStats;
  close(): void;
}

export interface MarketDataAdapter {
  readonly name: string;
  readonly displayName: string;
  readonly environment: "public" | "sandbox" | "paper" | "live";
  readonly assetClasses: AssetClass[];
  capabilities(): Capabilities;
  /** Instruments as the venue describes them. Keys are `<venue>:<symbol>`. */
  discover(symbols?: string[]): Promise<DiscoveredInstrument[]>;
  /** Stream quotes and trades for these symbols until closed. Reconnects on its own. */
  stream(symbols: string[], emit: (events: IngestEvent[]) => void): StreamHandle;
  history?(symbol: string, intervalMs: number, from: number, to: number): Promise<HistoryBar[]>;
  /** The documented endpoint history comes from (provenance). */
  historyEndpoint?: string;
}

export const none = (): Capabilities => Object.fromEntries(CAPABILITIES.map((c) => [c, false])) as Capabilities;
export const declare = (...caps: Capability[]): Capabilities => ({ ...none(), ...Object.fromEntries(caps.map((c) => [c, true])) });

/** Keep the raw payload bounded (the app stores at most 8,000 characters per event). */
export const bounded = (raw: string, max = 8_000) => (raw.length > max ? `${raw.slice(0, max - 20)}…[truncated]` : raw);
