/**
 * The risk engine. Deterministic, independent of strategies and of any model: it receives a proposal and the
 * state it must be judged against, and returns every check it made, passed or not. A proposal is approved only if
 * every check passes. Nothing in a proposal can switch a check off: limits come from the account's stored policy,
 * controls from the stored kill switch and breakers.
 */
import type { Instrument, OrderType, Side } from "./types.js";
import { floorTo, mid, spreadBps } from "./types.js";
import { sessionState } from "./sessions.js";

export interface RiskLimits {
  maxOrderNotional: number;
  maxPositionNotional: number;
  /** Gross notional across every instrument of the account. */
  maxGrossExposure: number;
  /** Per-venue gross notional. */
  maxVenueExposure: number;
  /** Largest share of equity in one instrument (0–1). */
  maxConcentration: number;
  /** Loss since the start of the UTC day, in the quote currency, at which new orders stop. */
  maxDailyLoss: number;
  /** Drawdown from peak equity (0–1) at which new orders stop. */
  maxDrawdown: number;
  /** Oldest a quote may be (venue time to now) for a decision to use it. */
  maxQuoteAgeMs: number;
  maxSpreadBps: number;
  maxOrdersPerMinute: number;
  /** A proposal with the same intent key inside this window is a duplicate. */
  duplicateWindowMs: number;
  allowShort: boolean;
}

export const DEFAULT_LIMITS: RiskLimits = {
  maxOrderNotional: 2_500,
  maxPositionNotional: 5_000,
  maxGrossExposure: 20_000,
  maxVenueExposure: 15_000,
  maxConcentration: 0.5,
  maxDailyLoss: 1_000,
  maxDrawdown: 0.1,
  maxQuoteAgeMs: 5_000,
  maxSpreadBps: 50,
  maxOrdersPerMinute: 20,
  duplicateWindowMs: 60_000,
  allowShort: false,
};

export interface RiskProposal {
  accountId: string;
  instrumentId: string;
  venue: string;
  side: Side;
  qty: number;
  type: OrderType;
  limitPrice?: number;
  stopPrice?: number;
  reduceOnly?: boolean;
  /** Same intent → same key (strategy, version, bar, instrument, side): the duplicate-submission guard. */
  intentKey: string;
  origin: "strategy" | "agent" | "person" | "operator";
}

export interface RiskState {
  now: number;
  instrument: Instrument;
  quote: { bid: number; ask: number; eventTime: number; receivedAt: number } | null;
  account: { mode: string; cash: number; equity: number; peakEquity: number; dayStartEquity: number; venue: string };
  positions: Array<{ instrumentId: string; venue: string; qty: number; mark: number }>;
  openOrders: Array<{ instrumentId: string; venue: string; side: Side; remaining: number; price: number }>;
  recentIntentKeys: string[];
  ordersLastMinute: number;
  controls: { tradingHalted: boolean; haltReason?: string; breakers: Array<{ name: string; tripped: boolean; reason?: string }> };
  limits: RiskLimits;
}

export interface RiskCheck {
  rule: string;
  passed: boolean;
  detail: string;
}

export interface RiskDecision {
  approved: boolean;
  checks: RiskCheck[];
  reasons: string[];
  /** Quantity rounded down to the venue's size increment (what would be sent). */
  qty: number;
  /** Reference price used for notional checks. */
  price: number;
  notional: number;
  /** Breakers this evaluation found breached (the application trips them). */
  breach: string[];
}

const fmt = (v: number) => (Math.abs(v) >= 100 ? v.toFixed(2) : v.toPrecision(6));

export function evaluateRisk(p: RiskProposal, st: RiskState): RiskDecision {
  const checks: RiskCheck[] = [];
  const breach: string[] = [];
  const add = (rule: string, passed: boolean, detail: string) => checks.push({ rule, passed, detail });
  const L = st.limits;
  const ins = st.instrument;

  // Whether this order only reduces exposure (computed first: the controls below depend on it).
  const qty = floorTo(p.qty, ins.sizeIncrement);
  const held = st.positions.find((x) => x.instrumentId === p.instrumentId)?.qty ?? 0;
  const pendingSigned = st.openOrders.filter((o) => o.instrumentId === p.instrumentId).reduce((s, o) => s + (o.side === "buy" ? o.remaining : -o.remaining), 0);
  const before = held + pendingSigned;
  const after = before + (p.side === "buy" ? qty : -qty);
  const reduces = Math.abs(after) < Math.abs(before) - 1e-12 && Math.sign(after) !== -Math.sign(before);

  // Global controls. The kill switch stops every new order; only an operator's explicit reduce-only order (closing
  // positions is a separate operation) passes it. A tripped circuit breaker puts the account in reduce-only mode:
  // it blocks new exposure, never an exit.
  const operatorReduce = p.reduceOnly === true && p.origin === "operator" && reduces;
  add("trading_halt", !st.controls.tradingHalted || operatorReduce, st.controls.tradingHalted ? (operatorReduce ? "halted; an operator's reduce-only order is allowed" : `trading is halted: ${st.controls.haltReason ?? "no reason given"}`) : "trading is not halted");
  for (const b of st.controls.breakers) add(`breaker:${b.name}`, !b.tripped || reduces, b.tripped ? (reduces ? `breaker ${b.name} is tripped; this order only reduces exposure` : `circuit breaker ${b.name} is tripped: ${b.reason ?? "limit breached"}; only reducing orders pass`) : `breaker ${b.name} is clear`);

  // Instrument and session.
  add("venue_match", ins.venue === p.venue && st.account.venue === p.venue, ins.venue === p.venue && st.account.venue === p.venue ? `account and instrument are both on ${p.venue}` : `account is on ${st.account.venue}, instrument on ${ins.venue}: balances are not transferable`);
  const session = sessionState(ins, st.now);
  add("trading_session", session.open, session.reason);

  // Data quality: never decide on stale or crossed data.
  const q = st.quote;
  if (!q) {
    add("fresh_quote", false, "no quote has been observed for this instrument");
  } else {
    const age = st.now - q.eventTime;
    add("fresh_quote", age <= L.maxQuoteAgeMs && age >= -L.maxQuoteAgeMs, `quote is ${age} ms old (limit ${L.maxQuoteAgeMs} ms)`);
    const valid = q.bid > 0 && q.ask >= q.bid;
    add("valid_market", valid, valid ? `bid ${q.bid} / ask ${q.ask}` : `invalid market: bid ${q.bid} / ask ${q.ask}`);
    if (valid) add("spread", spreadBps(q) <= L.maxSpreadBps, `spread ${spreadBps(q).toFixed(1)} bps (limit ${L.maxSpreadBps})`);
  }

  const price = p.type === "limit" && p.limitPrice ? p.limitPrice : q ? (p.side === "buy" ? q.ask : q.bid) : 0;
  const notional = qty * price;

  add("order_size", qty >= ins.minSize && qty > 0, qty > 0 ? `${qty} (venue minimum ${ins.minSize})` : `quantity rounds to 0 at increment ${ins.sizeIncrement}`);
  add("min_notional", notional >= ins.minNotional, `notional ${fmt(notional)} (venue minimum ${ins.minNotional})`);
  add("max_order_notional", notional <= L.maxOrderNotional, `notional ${fmt(notional)} (limit ${L.maxOrderNotional})`);
  if (p.type === "limit") add("limit_price", !!p.limitPrice && p.limitPrice > 0, p.limitPrice ? `limit ${p.limitPrice}` : "a limit order needs a limit price");
  if (p.type === "stop") add("stop_price", !!p.stopPrice && p.stopPrice > 0, p.stopPrice ? `stop ${p.stopPrice}` : "a stop order needs a stop price");

  // Position and exposure after the order, counting what is already resting.
  if (p.reduceOnly) add("reduce_only", reduces || Math.abs(after) < 1e-12, reduces ? "reduces the position" : "a reduce-only order would open or flip a position");
  const shortOk = after >= -1e-12 || (L.allowShort && ins.shortable);
  add("short_allowed", shortOk, after < -1e-12 ? (ins.shortable ? (L.allowShort ? "short allowed" : "the account's policy does not allow shorts") : `${ins.symbol} is not shortable on ${ins.venue}`) : "no short position");

  const mark = q ? mid(q) : price;
  const positionNotional = Math.abs(after) * mark;
  if (!reduces) {
    add("max_position", positionNotional <= L.maxPositionNotional, `position would be ${fmt(positionNotional)} (limit ${L.maxPositionNotional})`);
    const others = st.positions.filter((x) => x.instrumentId !== p.instrumentId);
    const gross = others.reduce((s, x) => s + Math.abs(x.qty) * x.mark, 0) + positionNotional;
    add("max_gross_exposure", gross <= L.maxGrossExposure, `gross exposure would be ${fmt(gross)} (limit ${L.maxGrossExposure})`);
    const venueGross = others.filter((x) => x.venue === p.venue).reduce((s, x) => s + Math.abs(x.qty) * x.mark, 0) + positionNotional;
    add("max_venue_exposure", venueGross <= L.maxVenueExposure, `exposure on ${p.venue} would be ${fmt(venueGross)} (limit ${L.maxVenueExposure})`);
    const conc = st.account.equity > 0 ? positionNotional / st.account.equity : Infinity;
    add("concentration", conc <= L.maxConcentration, `${(conc * 100).toFixed(1)}% of equity in ${ins.symbol} (limit ${(L.maxConcentration * 100).toFixed(0)}%)`);
    if (p.side === "buy") {
      const reserved = st.openOrders.filter((o) => o.side === "buy").reduce((s, o) => s + o.remaining * o.price, 0);
      const available = st.account.cash - reserved;
      add("available_balance", notional <= available, `needs ${fmt(notional)} ${ins.quote}; ${fmt(available)} available after ${fmt(reserved)} reserved by open orders`);
    }
  } else {
    add("exposure", true, "the order reduces exposure: exposure limits do not block it");
  }

  // Loss limits: breaching one trips its breaker.
  const dayPnl = st.account.equity - st.account.dayStartEquity;
  const dailyOk = dayPnl > -L.maxDailyLoss;
  if (!dailyOk) breach.push("daily_loss");
  add("max_daily_loss", dailyOk || reduces, `today's P&L ${fmt(dayPnl)} (limit -${L.maxDailyLoss})`);
  const dd = st.account.peakEquity > 0 ? 1 - st.account.equity / st.account.peakEquity : 0;
  const ddOk = dd < L.maxDrawdown;
  if (!ddOk) breach.push("drawdown");
  add("max_drawdown", ddOk || reduces, `drawdown ${(dd * 100).toFixed(2)}% (limit ${(L.maxDrawdown * 100).toFixed(1)}%)`);

  // Duplicates and rate.
  const dup = st.recentIntentKeys.includes(p.intentKey);
  add("duplicate", !dup, dup ? `an order for the same intent (${p.intentKey}) already exists` : "first order for this intent");
  add("order_rate", st.ordersLastMinute < L.maxOrdersPerMinute, `${st.ordersLastMinute} orders in the last minute (limit ${L.maxOrdersPerMinute})`);

  const failed = checks.filter((c) => !c.passed);
  return { approved: failed.length === 0, checks, reasons: failed.map((c) => c.detail), qty, price, notional, breach };
}
