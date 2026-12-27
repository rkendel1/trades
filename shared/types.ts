/**
 * The common market and trading vocabulary. Pure types and small pure helpers: no I/O, no platform, no locale.
 * Used by the application (feltkit/), the gateway (gateway/), the backtester and the frontend alike.
 */

export const ASSET_CLASSES = ["crypto", "equity", "fx", "future", "commodity", "option", "prediction", "fixed_income"] as const;
export type AssetClass = (typeof ASSET_CLASSES)[number];

/**
 * When an instrument trades. Markets do not share hours: "24x7" (crypto), "us_equities" (09:30–16:00 New York,
 * weekdays; holidays come from the venue's own status, see sessions.ts), "fx_24x5" (Sunday 17:00 to Friday 17:00
 * New York), "venue" (only the venue's reported status decides).
 */
export const SESSIONS = ["24x7", "us_equities", "fx_24x5", "venue"] as const;
export type SessionCalendar = (typeof SESSIONS)[number];

export interface Instrument {
  /** `<venue>:<venue symbol>`: the same asset on two venues is two instruments, never assumed fungible. */
  id: string;
  venue: string;
  symbol: string;
  assetClass: AssetClass;
  base: string;
  quote: string;
  /** Smallest price step and size step, as the venue states them. Orders are rounded to these, never past them. */
  priceIncrement: number;
  sizeIncrement: number;
  minSize: number;
  minNotional: number;
  session: SessionCalendar;
  /** Units of the base per contract (1 for spot). Futures, options and prediction contracts differ. */
  contractSize: number;
  /** Settlement convention as stated by the venue (e.g. "T+0", "T+1", "cash", "physical"). */
  settlement: string;
  expiry?: number;
  shortable: boolean;
  status: "online" | "halted" | "closed" | "unknown";
}

/** How good an observation is. Never silently treated as current: consumers check `staleAfter`. */
export interface Quality {
  /** Milliseconds between the venue's event time and the gateway receiving it (negative = clock skew). */
  latencyMs: number;
  /** A sequence gap was detected immediately before this event on its stream. */
  gapBefore: boolean;
  /** Derived (e.g. a bar built from trades) rather than reported by the venue. */
  derived: boolean;
}

export type MarketEventKind = "quote" | "trade" | "bar" | "book" | "status";

/** One normalized observation, with the provider's own payload kept beside it. */
export interface MarketEvent {
  kind: MarketEventKind;
  provider: string;
  instrumentId: string;
  /** The provider's stream/channel this came from: sequence numbers are per stream. */
  stream: string;
  sequence?: number;
  providerEventId?: string;
  /** When the venue says it happened (ms since epoch). */
  eventTime: number;
  /** When the gateway received it. */
  receivedAt: number;
  quote?: { bid: number; ask: number; bidSize?: number; askSize?: number; last?: number };
  trade?: { price: number; size: number; side?: "buy" | "sell" };
  bar?: Bar;
  book?: { bids: Array<[number, number]>; asks: Array<[number, number]> };
  status?: { state: Instrument["status"]; detail?: string };
  /** The provider's original message (bounded). Evidence: what the venue actually said. */
  raw: string;
  quality: Quality;
}

export interface Bar {
  instrumentId: string;
  /** Interval length in ms. */
  interval: number;
  /** Interval start (ms since epoch, aligned to the interval). */
  start: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  trades: number;
}

export type Side = "buy" | "sell";
export type OrderType = "market" | "limit" | "stop";

/** What a strategy wants. It is a proposal: it has no authority until the risk engine approves it. */
export interface Intent {
  instrumentId: string;
  side: Side;
  qty: number;
  type: OrderType;
  limitPrice?: number;
  stopPrice?: number;
  reason: string;
  /** Only reduces an existing position (never opens or flips one). */
  reduceOnly?: boolean;
  /** Cancel whatever has not filled after this long (quotes that a strategy refreshes every bar). */
  ttlMs?: number;
}

export interface Position {
  instrumentId: string;
  qty: number;
  avgPrice: number;
  realizedPnl: number;
  fees: number;
}

export interface Fill {
  instrumentId: string;
  side: Side;
  qty: number;
  price: number;
  fee: number;
  time: number;
  liquidity: "maker" | "taker";
}

/** Number of decimals an increment implies (0.01 → 2, 1e-8 → 8, 1 → 0). */
export function decimalsOf(increment: number): number {
  if (!(increment > 0)) return 8;
  const d = Math.round(-Math.log10(increment));
  return Math.max(0, Math.min(12, d));
}

/** Round down to the increment (sizes: never trade more than asked). */
export function floorTo(value: number, increment: number): number {
  if (!(increment > 0)) return value;
  // Tolerance in steps, not in units: 0.6306721 / 1e-8 is 63067209.99999999 in floating point, and must floor to
  // 63067210, or selling a whole position would leave one increment of dust behind.
  const steps = Math.floor(value / increment + 1e-6);
  return Number((steps * increment).toFixed(decimalsOf(increment)));
}

/** Round to the nearest increment (prices). */
export function roundTo(value: number, increment: number): number {
  if (!(increment > 0)) return value;
  return Number((Math.round(value / increment) * increment).toFixed(decimalsOf(increment)));
}

export const mid = (q: { bid: number; ask: number }) => (q.bid + q.ask) / 2;
export const spreadBps = (q: { bid: number; ask: number }) => ((q.ask - q.bid) / mid(q)) * 10_000;

/** Align a time to the start of its interval. */
export const alignTo = (time: number, interval: number) => Math.floor(time / interval) * interval;
