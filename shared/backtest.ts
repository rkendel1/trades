/**
 * The backtester: replays closed bars through the same strategy step and the same risk engine the live pipeline
 * uses, and fills through the simulated venue's bar rule.
 *
 * Order of events at each timestamp t (no look-ahead):
 *   1. orders accepted at an earlier close fill against bars starting at t (their open is the first price they can see);
 *   2. orders past their time-to-live expire;
 *   3. positions are marked at each bar's close; one equity point is recorded;
 *   4. the strategy decides on bars closed by then, when its primary instrument closed a bar;
 *   5. each intent is judged by the risk engine; approved ones rest until the next bar.
 *
 * Reproducible: the result carries a fingerprint of (strategy kind and version, parameters, instruments, dataset,
 * assumptions, limits, starting capital). Same inputs, same fingerprint, same result.
 */
import { fingerprint } from "./hash.js";
import { applyFill, cashDelta, emptyPosition, unrealized } from "./ledger.js";
import type { EquityPoint, Metrics, RoundTrip } from "./metrics.js";
import { computeMetrics } from "./metrics.js";
import type { RiskDecision, RiskLimits } from "./risk.js";
import { evaluateRisk } from "./risk.js";
import { intentKey, step } from "./runtime.js";
import type { SimAssumptions, SimOrder } from "./simvenue.js";
import { trySimFillBar } from "./simvenue.js";
import type { StrategyDefinition } from "./strategy.js";
import type { Bar, Fill, Instrument, Intent, Position } from "./types.js";

export interface BacktestSpec {
  strategy: StrategyDefinition;
  params: Record<string, unknown>;
  instruments: Instrument[];
  bars: Record<string, Bar[]>;
  startingCash: number;
  assumptions: SimAssumptions;
  limits: RiskLimits;
}

export interface BacktestDecision {
  t: number;
  signal: string;
  reason: string;
  indicators: Record<string, number>;
  intents: number;
}

export interface BacktestOrder {
  t: number;
  intent: Intent;
  intentKey: string;
  approved: boolean;
  reasons: string[];
  qty: number;
  filledQty: number;
  state: "filled" | "partially_filled" | "expired" | "rejected" | "open";
}

export interface BacktestResult {
  fingerprint: string;
  datasetFingerprint: string;
  metrics: Metrics;
  decisions: BacktestDecision[];
  orders: BacktestOrder[];
  fills: Fill[];
  trips: RoundTrip[];
  /** At most `maxCurvePoints`, evenly sampled, first and last kept. */
  curve: EquityPoint[];
  assumptionsStated: string[];
}

export function datasetFingerprint(bars: Record<string, Bar[]>): string {
  const ids = Object.keys(bars).sort();
  return fingerprint(ids.map((id) => [id, bars[id].map((b) => [b.start, b.interval, b.open, b.high, b.low, b.close, b.volume])]));
}

export function backtestFingerprint(spec: BacktestSpec): string {
  return fingerprint({
    strategy: `${spec.strategy.kind}@${spec.strategy.version}`,
    params: spec.params,
    instruments: spec.instruments.map((i) => ({ id: i.id, inc: [i.priceIncrement, i.sizeIncrement, i.minSize, i.minNotional], shortable: i.shortable, session: i.session })),
    dataset: datasetFingerprint(spec.bars),
    assumptions: spec.assumptions,
    limits: spec.limits,
    startingCash: spec.startingCash,
  });
}

const DAY = 86_400_000;

export function runBacktest(spec: BacktestSpec, options: { maxCurvePoints?: number; assignmentId?: string } = {}): BacktestResult {
  const def = spec.strategy;
  const ids = spec.instruments.map((i) => i.id);
  const byId = new Map(spec.instruments.map((i) => [i.id, i] as const));
  const quotes = new Set(spec.instruments.map((i) => i.quote));
  if (quotes.size > 1) throw new Error(`instruments are quoted in different currencies (${[...quotes].join(", ")}); a backtest needs one`);
  const series: Record<string, Bar[]> = {};
  for (const id of ids) series[id] = [...(spec.bars[id] ?? [])].sort((a, b) => a.start - b.start);
  const interval = series[ids[0]]?.[0]?.interval ?? 60_000;
  const times = [...new Set(ids.flatMap((id) => series[id].map((b) => b.start)))].sort((a, b) => a - b);
  const assignmentId = options.assignmentId ?? "backtest";

  let cash = spec.startingCash;
  const positions = new Map<string, Position>(ids.map((id) => [id, emptyPosition(id)]));
  const marks = new Map<string, number>();
  const seen: Record<string, Bar[]> = Object.fromEntries(ids.map((id) => [id, []]));
  const cursor: Record<string, number> = Object.fromEntries(ids.map((id) => [id, 0]));
  const open: Array<SimOrder & { ref: BacktestOrder; expiresAt?: number }> = [];
  const decisions: BacktestDecision[] = [];
  const orders: BacktestOrder[] = [];
  const fills: Fill[] = [];
  const trips: RoundTrip[] = [];
  const openTrips = new Map<string, { side: "long" | "short"; openedAt: number; realizedAtOpen: number }>();
  const curve: EquityPoint[] = [];
  const recentKeys: Array<{ key: string; t: number }> = [];
  const orderTimes: number[] = [];
  let state: Record<string, unknown> = {};
  let peak = spec.startingCash;
  let dayStart = spec.startingCash;
  let day = -1;
  let tradedNotional = 0;
  let fees = 0;
  const breakers = { daily_loss: false, drawdown: false };

  const equity = () => cash + [...positions.values()].reduce((s, p) => s + p.qty * (marks.get(p.instrumentId) ?? p.avgPrice), 0);
  const exposure = () => [...positions.values()].reduce((s, p) => s + Math.abs(p.qty) * (marks.get(p.instrumentId) ?? p.avgPrice), 0);

  const record = (fill: Fill) => {
    const before = positions.get(fill.instrumentId)!;
    const { position } = applyFill(before, fill);
    positions.set(fill.instrumentId, position);
    cash += cashDelta(fill);
    tradedNotional += fill.qty * fill.price;
    fees += fill.fee;
    fills.push(fill);
    // Round trips: a trip opens when a position leaves zero and closes when it returns to (or crosses) zero.
    const trip = openTrips.get(fill.instrumentId);
    if (trip && (position.qty === 0 || Math.sign(position.qty) !== (trip.side === "long" ? 1 : -1))) {
      trips.push({ instrumentId: fill.instrumentId, side: trip.side, openedAt: trip.openedAt, closedAt: fill.time, pnl: position.realizedPnl - trip.realizedAtOpen });
      openTrips.delete(fill.instrumentId);
    }
    if (!openTrips.has(fill.instrumentId) && position.qty !== 0) openTrips.set(fill.instrumentId, { side: position.qty > 0 ? "long" : "short", openedAt: fill.time, realizedAtOpen: position.realizedPnl });
  };

  for (const t of times) {
    const now = t + interval;
    const current: Record<string, Bar | undefined> = {};
    for (const id of ids) {
      const s = series[id];
      if (cursor[id] < s.length && s[cursor[id]].start === t) current[id] = s[cursor[id]++];
    }

    // 1. Fills at this bar's open for orders accepted earlier.
    for (const o of [...open]) {
      const bar = current[o.instrumentId];
      if (!bar) continue;
      const r = trySimFillBar(o, bar, spec.assumptions, byId.get(o.instrumentId)!.sizeIncrement);
      if (r.fill) {
        record(r.fill);
        o.filledQty += r.fill.qty;
        o.ref.filledQty = o.filledQty;
        o.ref.state = o.filledQty >= o.qty - 1e-12 ? "filled" : "partially_filled";
        if (o.ref.state === "filled") open.splice(open.indexOf(o), 1);
      }
    }
    // 2. Expiry.
    for (const o of [...open]) if (o.expiresAt !== undefined && now >= o.expiresAt) {
      o.ref.state = o.filledQty > 0 ? "partially_filled" : "expired";
      open.splice(open.indexOf(o), 1);
    }
    // 3. Marks and equity.
    for (const id of ids) {
      const bar = current[id];
      if (bar) {
        marks.set(id, bar.close);
        seen[id].push(bar);
      }
    }
    const utcDay = Math.floor(now / DAY);
    const eq = equity();
    if (utcDay !== day) {
      day = utcDay;
      dayStart = eq;
      breakers.daily_loss = false;
    }
    peak = Math.max(peak, eq);
    curve.push({ t: now, equity: eq, exposure: exposure() });

    // 4. Decide when the primary instrument closed a bar.
    const primary = current[ids[0]];
    if (!primary) continue;
    // The working position: fills plus resting orders (as in the live pipeline).
    const posMap = Object.fromEntries(ids.map((id) => [id, positions.get(id)!.qty + open.filter((o) => o.instrumentId === id).reduce((s, o) => s + (o.side === "buy" ? 1 : -1) * (o.qty - o.filledQty), 0)]));
    const out = step(def, { now, instruments: ids, bars: seen, positions: posMap, equity: eq, params: spec.params, state });
    if (out.state) state = out.state;
    decisions.push({ t: now, signal: out.signal, reason: out.reason, indicators: out.indicators, intents: out.intents.length });

    // 5. Risk, then rest the approved orders.
    while (recentKeys.length && recentKeys[0].t < now - spec.limits.duplicateWindowMs) recentKeys.shift();
    while (orderTimes.length && orderTimes[0] < now - 60_000) orderTimes.shift();
    for (const intent of out.intents) {
      const ins = byId.get(intent.instrumentId)!;
      const close = marks.get(intent.instrumentId)!;
      const half = (spec.assumptions.spreadBps / 20_000) * close;
      const key = intentKey(assignmentId, def, primary.start, intent);
      const decision: RiskDecision = evaluateRisk(
        { accountId: "backtest", instrumentId: ins.id, venue: ins.venue, side: intent.side, qty: intent.qty, type: intent.type, limitPrice: intent.limitPrice, stopPrice: intent.stopPrice, reduceOnly: intent.reduceOnly, intentKey: key, origin: "strategy" },
        {
          now,
          instrument: { ...ins, status: "online" },
          quote: { bid: close - half, ask: close + half, eventTime: now, receivedAt: now },
          // Backtests pool capital across venues (stated in assumptionsStated); the venue check is satisfied per order.
          account: { mode: "simulation", cash, equity: eq, peakEquity: peak, dayStartEquity: dayStart, venue: ins.venue },
          positions: ids.map((id) => ({ instrumentId: id, venue: byId.get(id)!.venue, qty: positions.get(id)!.qty, mark: marks.get(id) ?? 0 })),
          openOrders: open.map((o) => ({ instrumentId: o.instrumentId, venue: byId.get(o.instrumentId)!.venue, side: o.side, remaining: o.qty - o.filledQty, price: o.limitPrice ?? marks.get(o.instrumentId) ?? 0 })),
          recentIntentKeys: recentKeys.map((k) => k.key),
          ordersLastMinute: orderTimes.length,
          controls: { tradingHalted: false, breakers: [{ name: "daily_loss", tripped: breakers.daily_loss }, { name: "drawdown", tripped: breakers.drawdown }] },
          limits: spec.limits,
        },
      );
      for (const b of decision.breach) breakers[b as keyof typeof breakers] = true;
      const ref: BacktestOrder = { t: now, intent, intentKey: key, approved: decision.approved, reasons: decision.reasons, qty: decision.qty, filledQty: 0, state: decision.approved ? "open" : "rejected" };
      orders.push(ref);
      if (!decision.approved) continue;
      recentKeys.push({ key, t: now });
      orderTimes.push(now);
      open.push({ instrumentId: ins.id, side: intent.side, type: intent.type, qty: decision.qty, filledQty: 0, limitPrice: intent.limitPrice, stopPrice: intent.stopPrice, acceptedAt: now, ref, expiresAt: intent.ttlMs ? now + intent.ttlMs : undefined });
    }
  }

  const realizedPnl = [...positions.values()].reduce((s, p) => s + p.realizedPnl, 0);
  const unrealizedPnl = [...positions.values()].reduce((s, p) => s + unrealized(p, marks.get(p.instrumentId) ?? p.avgPrice), 0);
  const metrics = computeMetrics(curve, trips, { periodMs: interval, tradedNotional, fees, realizedPnl, unrealizedPnl });
  const max = options.maxCurvePoints ?? 400;
  const sampled = curve.length <= max ? curve : curve.filter((_, i) => i === 0 || i === curve.length - 1 || i % Math.ceil(curve.length / max) === 0);
  return {
    fingerprint: backtestFingerprint(spec),
    datasetFingerprint: datasetFingerprint(spec.bars),
    metrics,
    decisions,
    orders,
    fills,
    trips,
    curve: sampled,
    assumptionsStated: [
      "Decisions use closed bars only; orders fill no earlier than the next bar's open.",
      `Market orders pay the open ± ${spec.assumptions.spreadBps / 2} bps half-spread + ${spec.assumptions.slippageBps} bps slippage; fees ${spec.assumptions.takerFeeBps} bps taker / ${spec.assumptions.makerFeeBps} bps maker.`,
      `At most ${(spec.assumptions.maxParticipation * 100).toFixed(0)}% of a bar's volume fills per bar${spec.assumptions.partialFills ? "; the rest waits" : "; orders wait for a full fill"}.`,
      "Latency is assumed shorter than one bar and is covered by the slippage assumption.",
      "Capital is pooled across venues (live accounts are not).",
      "Only the instruments given are replayed: delisted instruments are absent unless their bars are included (survivorship).",
      "Sessions: bars are assumed to be in-session; the dataset decides.",
    ],
  };
}
