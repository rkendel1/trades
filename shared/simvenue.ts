/**
 * The simulated venue: how an order fills against observed market data, under stated assumptions.
 * Used for simulation and paper accounts on live data, and for backtests on replayed bars.
 *
 * Rules (no look-ahead):
 *  - An order can fill only against an observation whose venue time is at least `latencyMs` after the order was
 *    accepted. The observation that produced the decision can never fill it.
 *  - A market buy pays the ask (a sell receives the bid) plus slippage. A limit order fills only when the opposite
 *    side reaches its limit, at the better of the two. A stop becomes a market order once the last trade or mid
 *    crosses the stop.
 *  - Liquidity: at most `maxParticipation` of the displayed size (or of the bar's volume) per observation; with
 *    `partialFills` off, an order waits until it can fill in full.
 */
import type { Fill, OrderType, Side } from "./types.js";
import { floorTo, roundTo } from "./types.js";

export interface SimAssumptions {
  takerFeeBps: number;
  makerFeeBps: number;
  slippageBps: number;
  latencyMs: number;
  maxParticipation: number;
  partialFills: boolean;
  /** For bar replay only: spread assumed around the bar's open, since bars carry no bid/ask. */
  spreadBps: number;
}

export const DEFAULT_ASSUMPTIONS: SimAssumptions = {
  takerFeeBps: 60, // Coinbase Advanced's lowest-volume taker tier is 0.60%; stated, not hidden
  makerFeeBps: 40,
  slippageBps: 2,
  latencyMs: 250,
  maxParticipation: 0.25,
  partialFills: true,
  spreadBps: 2,
};

export interface SimOrder {
  instrumentId: string;
  side: Side;
  type: OrderType;
  qty: number;
  filledQty: number;
  limitPrice?: number;
  stopPrice?: number;
  triggered?: boolean;
  acceptedAt: number;
}

/** What the venue can see at one moment. Sizes are optional: some feeds (ticker) carry them, bars carry volume. */
export interface Touch {
  time: number;
  bid: number;
  ask: number;
  bidSize?: number;
  askSize?: number;
  last?: number;
  /** Volume available in this observation when there is no displayed size (bar replay). */
  volume?: number;
}

export interface SimResult {
  fill?: Fill;
  triggered?: boolean;
  /** Why it did not fill, for the record. */
  waiting?: string;
}

export function trySimFill(order: SimOrder, touch: Touch, a: SimAssumptions, sizeIncrement: number): SimResult {
  // On the venue's size grid: qty − filled in floating point leaves residue (0.20869613000000004) and dust fills.
  const remaining = roundTo(order.qty - order.filledQty, sizeIncrement);
  if (remaining <= 0) return { waiting: "already filled" };
  if (touch.time < order.acceptedAt + a.latencyMs) return { waiting: "within the latency assumption" };
  if (!(touch.bid > 0 && touch.ask > 0 && touch.ask >= touch.bid)) return { waiting: "no valid two-sided market" };

  let triggered = order.triggered ?? false;
  if (order.type === "stop" && !triggered) {
    const ref = touch.last ?? (touch.bid + touch.ask) / 2;
    const crossed = order.side === "buy" ? ref >= (order.stopPrice ?? Infinity) : ref <= (order.stopPrice ?? -Infinity);
    if (!crossed) return { waiting: "stop not reached" };
    triggered = true;
  }

  const buy = order.side === "buy";
  const far = buy ? touch.ask : touch.bid;
  let price: number;
  let liquidity: Fill["liquidity"] = "taker";
  if (order.type === "limit") {
    const limit = order.limitPrice!;
    if (buy ? far > limit : far < limit) return { waiting: "limit not reached", triggered };
    price = buy ? Math.min(limit, far) : Math.max(limit, far);
    liquidity = far === limit ? "maker" : "taker";
  } else {
    const slip = (a.slippageBps / 10_000) * far;
    price = buy ? far + slip : far - slip;
  }

  const displayed = buy ? touch.askSize : touch.bidSize;
  const available = displayed !== undefined ? displayed : touch.volume;
  let qty = remaining;
  if (available !== undefined) {
    const cap = floorTo(available * a.maxParticipation, sizeIncrement);
    if (cap <= 0) return { waiting: "no displayed liquidity", triggered };
    if (cap < remaining) {
      if (!a.partialFills) return { waiting: "not enough liquidity for a full fill", triggered };
      qty = cap;
    }
  }
  const feeBps = liquidity === "maker" ? a.makerFeeBps : a.takerFeeBps;
  const fee = (qty * price * feeBps) / 10_000;
  return { fill: { instrumentId: order.instrumentId, side: order.side, qty, price, fee, time: touch.time, liquidity }, triggered };
}

/**
 * Fill against a replayed bar that started after the order was accepted (the decision is made on the previous
 * bar's close, so the earliest price it can trade at is this bar's open).
 *  - market: the open, plus half the assumed spread and slippage;
 *  - limit: only if the bar's range reached the limit; at the open when it was already better, else at the limit;
 *  - stop: only if the bar's range reached the stop; at the worse of the stop and the open, plus slippage.
 * Liquidity: at most `maxParticipation` of the bar's volume.
 */
export function trySimFillBar(order: SimOrder, bar: { start: number; open: number; high: number; low: number; volume: number }, a: SimAssumptions, sizeIncrement: number): SimResult {
  const remaining = roundTo(order.qty - order.filledQty, sizeIncrement);
  if (remaining <= 0) return { waiting: "already filled" };
  if (bar.start < order.acceptedAt) return { waiting: "bar started before the order existed" };
  const buy = order.side === "buy";
  const half = (a.spreadBps / 20_000) * bar.open;
  const slip = (a.slippageBps / 10_000) * bar.open;
  let price: number;
  let liquidity: Fill["liquidity"] = "taker";
  if (order.type === "market") {
    price = buy ? bar.open + half + slip : bar.open - half - slip;
  } else if (order.type === "limit") {
    const limit = order.limitPrice!;
    if (buy ? bar.low > limit : bar.high < limit) return { waiting: "limit not reached" };
    const atOpen = buy ? bar.open + half <= limit : bar.open - half >= limit;
    price = atOpen ? (buy ? bar.open + half : bar.open - half) : limit;
    liquidity = atOpen ? "taker" : "maker";
  } else {
    const stop = order.stopPrice!;
    if (buy ? bar.high < stop : bar.low > stop) return { waiting: "stop not reached" };
    price = buy ? Math.max(stop, bar.open) + half + slip : Math.min(stop, bar.open) - half - slip;
  }
  const cap = floorTo(bar.volume * a.maxParticipation, sizeIncrement);
  if (cap <= 0) return { waiting: "no volume in this bar" };
  let qty = remaining;
  if (cap < remaining) {
    if (!a.partialFills) return { waiting: "not enough volume for a full fill" };
    qty = cap;
  }
  const fee = (qty * price * (liquidity === "maker" ? a.makerFeeBps : a.takerFeeBps)) / 10_000;
  return { fill: { instrumentId: order.instrumentId, side: order.side, qty, price, fee, time: bar.start, liquidity } };
}

/** The touch a bar implies at its open, for replay: the only price known at the start of the bar. */
export function touchFromBarOpen(bar: { start: number; open: number; volume: number }, a: SimAssumptions): Touch {
  const half = (a.spreadBps / 20_000) * bar.open;
  return { time: bar.start, bid: bar.open - half, ask: bar.open + half, last: bar.open, volume: bar.volume };
}
