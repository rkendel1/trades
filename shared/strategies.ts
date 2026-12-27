/**
 * The strategy library. Each is a capability, not a promise of profit: it states what it does, what it needs,
 * and where it is known to fail. Long-only unless `allowShort` is set and the instrument is shortable (the risk
 * engine refuses a short on an instrument that is not).
 */
import { atr, closes, ema, highestBefore, logReturns, lowestBefore, realizedVol, roc, rsi, sma, stdev, zscore } from "./indicators.js";
import type { StrategyDefinition, StrategyInput, StrategyOutput } from "./strategy.js";
import { aligned, last, moveTo } from "./strategy.js";
import type { Bar, Intent } from "./types.js";

const notional = { name: "notional", type: "number", default: 1000, min: 1, max: 10_000_000, description: "Position size in the quote currency" } as const;
const allowShort = { name: "allowShort", type: "boolean", default: false, description: "Take short positions (only where the instrument is shortable)" } as const;

const hold = (reason: string, indicators: Record<string, number> = {}): StrategyOutput => ({ signal: "hold", reason, indicators, intents: [] });
const n = (v: unknown) => v as number;

/** The shared shape of single-instrument "long / flat / short" strategies. */
function directional(input: StrategyInput, want: "long" | "short" | "flat" | "keep", reason: string, indicators: Record<string, number>): StrategyOutput {
  const id = input.instruments[0];
  const bar = last(input.bars[id])!;
  const current = input.positions[id] ?? 0;
  const size = n(input.params.notional) / bar.close;
  if (want === "keep") return { signal: "hold", reason, indicators, intents: [] };
  if (want === "short" && !input.params.allowShort) want = "flat";
  const target = want === "long" ? (current > 0 ? current : size) : want === "short" ? (current < 0 ? current : -size) : 0;
  const intents = moveTo(id, current, target, reason);
  return { signal: intents.length ? want : "hold", reason: intents.length ? reason : `${reason}; already ${want}`, indicators, intents };
}

const single = { min: 1, max: 1, describe: "one instrument" };
const pair = { min: 2, max: 2, describe: "two instruments: [traded or A, reference or B]" };

export const momentum: StrategyDefinition = {
  kind: "momentum",
  name: "Momentum",
  description: "Holds an instrument while its recent rate of change is strongly positive.",
  version: "1.0.0",
  instruments: single,
  params: [
    { name: "lookback", type: "integer", default: 20, min: 2, max: 500, description: "Bars over which the rate of change is measured" },
    { name: "threshold", type: "number", default: 0.002, min: 0, max: 1, description: "Rate of change (fraction) needed to enter; its negative exits" },
    notional,
    allowShort,
  ],
  requiredData: ["closed bars"],
  entry: "Rate of change over `lookback` bars above `threshold`.",
  exit: "Rate of change below `-threshold` (goes short instead when shorting is allowed).",
  sizing: "Fixed `notional` at the entry bar's close.",
  risk: "Needs a fresh quote and passes every risk check like any proposal.",
  limitations: ["Whipsaws in range-bound markets", "Enters after the move has started by construction"],
  warmup: (p) => n(p.lookback) + 1,
  evaluate(input) {
    const c = closes(input.bars[input.instruments[0]]);
    const r = roc(c, n(input.params.lookback));
    if (Number.isNaN(r)) return hold("not enough bars yet");
    const th = n(input.params.threshold);
    const ind = { roc: r, threshold: th };
    if (r > th) return directional(input, "long", `rate of change ${(r * 100).toFixed(3)}% is above ${(th * 100).toFixed(3)}%`, ind);
    if (r < -th) return directional(input, "short", `rate of change ${(r * 100).toFixed(3)}% is below -${(th * 100).toFixed(3)}%`, ind);
    return directional(input, "keep", "rate of change inside the threshold", ind);
  },
};

export const meanReversion: StrategyDefinition = {
  kind: "mean_reversion",
  name: "Mean reversion",
  description: "Buys when price is far below its recent average, and exits as it returns.",
  version: "1.0.0",
  instruments: single,
  params: [
    { name: "period", type: "integer", default: 20, min: 3, max: 500, description: "Bars in the moving average and deviation" },
    { name: "entryZ", type: "number", default: 2, min: 0.1, max: 10, description: "Standard deviations below the mean to enter" },
    { name: "exitZ", type: "number", default: 0, min: -10, max: 10, description: "Exit once the z-score is back above this" },
    notional,
    allowShort,
  ],
  requiredData: ["closed bars"],
  entry: "z-score of the close below `-entryZ` (above `entryZ` to short).",
  exit: "z-score back above `exitZ` (below `-exitZ` for a short).",
  sizing: "Fixed `notional`.",
  risk: "Catches falling prices by design: depends on the daily-loss and drawdown limits.",
  limitations: ["Fails in trending markets", "Assumes the recent mean is meaningful"],
  warmup: (p) => n(p.period),
  evaluate(input) {
    const id = input.instruments[0];
    const z = zscore(closes(input.bars[id]), n(input.params.period));
    if (Number.isNaN(z)) return hold("not enough bars yet");
    const pos = input.positions[id] ?? 0;
    const { entryZ, exitZ } = input.params as { entryZ: number; exitZ: number };
    const ind = { z, entryZ, exitZ };
    if (pos > 0 && z >= exitZ) return directional(input, "flat", `z-score ${z.toFixed(2)} back above ${exitZ}`, ind);
    if (pos < 0 && z <= -exitZ) return directional(input, "flat", `z-score ${z.toFixed(2)} back below ${-exitZ}`, ind);
    if (pos === 0 && z < -entryZ) return directional(input, "long", `z-score ${z.toFixed(2)} below -${entryZ}`, ind);
    if (pos === 0 && z > entryZ && input.params.allowShort) return directional(input, "short", `z-score ${z.toFixed(2)} above ${entryZ}`, ind);
    return hold(`z-score ${z.toFixed(2)}: no entry or exit`, ind);
  },
};

export const trendFollowing: StrategyDefinition = {
  kind: "trend_following",
  name: "Trend following",
  description: "Long while the fast moving average is above the slow one.",
  version: "1.0.0",
  instruments: single,
  params: [
    { name: "fast", type: "integer", default: 10, min: 2, max: 500, description: "Fast EMA period" },
    { name: "slow", type: "integer", default: 30, min: 3, max: 1000, description: "Slow EMA period" },
    notional,
    allowShort,
  ],
  requiredData: ["closed bars"],
  entry: "Fast EMA above slow EMA.",
  exit: "Fast EMA below slow EMA.",
  sizing: "Fixed `notional`.",
  risk: "Standard checks.",
  limitations: ["Late at turning points", "Many small losses in sideways markets"],
  warmup: (p) => Math.max(n(p.fast), n(p.slow)) + 1,
  evaluate(input) {
    const c = closes(input.bars[input.instruments[0]]);
    const { fast, slow } = input.params as { fast: number; slow: number };
    if (fast >= slow) return hold("fast period must be shorter than slow");
    const f = ema(c, fast);
    const s = ema(c, slow);
    if (Number.isNaN(f) || Number.isNaN(s)) return hold("not enough bars yet");
    const ind = { fastEma: f, slowEma: s };
    return f > s ? directional(input, "long", "fast EMA above slow EMA", ind) : directional(input, "short", "fast EMA below slow EMA", ind);
  },
};

export const breakout: StrategyDefinition = {
  kind: "breakout",
  name: "Breakout",
  description: "Enters when price closes above its recent range; exits below a shorter range.",
  version: "1.0.0",
  instruments: single,
  params: [
    { name: "entryBars", type: "integer", default: 20, min: 2, max: 500, description: "Range for the entry high" },
    { name: "exitBars", type: "integer", default: 10, min: 2, max: 500, description: "Range for the exit low" },
    notional,
  ],
  requiredData: ["closed bars (high, low, close)"],
  entry: "Close above the highest high of the previous `entryBars`.",
  exit: "Close below the lowest low of the previous `exitBars`.",
  sizing: "Fixed `notional`.",
  risk: "Standard checks.",
  limitations: ["False breakouts", "Long only"],
  warmup: (p) => Math.max(n(p.entryBars), n(p.exitBars)) + 1,
  evaluate(input) {
    const id = input.instruments[0];
    const bars = input.bars[id];
    const hi = highestBefore(bars, n(input.params.entryBars));
    const lo = lowestBefore(bars, n(input.params.exitBars));
    if (Number.isNaN(hi) || Number.isNaN(lo)) return hold("not enough bars yet");
    const close = last(bars)!.close;
    const pos = input.positions[id] ?? 0;
    const ind = { close, rangeHigh: hi, rangeLow: lo };
    if (pos === 0 && close > hi) return directional(input, "long", `close ${close} above the ${input.params.entryBars}-bar high ${hi}`, ind);
    if (pos > 0 && close < lo) return directional(input, "flat", `close ${close} below the ${input.params.exitBars}-bar low ${lo}`, ind);
    return hold("inside the range", ind);
  },
};

export const volatilityTarget: StrategyDefinition = {
  kind: "volatility_target",
  name: "Volatility targeting",
  description: "Holds a position sized so its volatility stays near a target, only while momentum is positive.",
  version: "1.0.0",
  instruments: single,
  params: [
    { name: "volBars", type: "integer", default: 30, min: 5, max: 1000, description: "Bars of log returns for realized volatility" },
    { name: "targetVol", type: "number", default: 0.001, min: 0.00001, max: 1, description: "Target volatility per bar" },
    { name: "maxScale", type: "number", default: 2, min: 0.1, max: 10, description: "Most the size may scale above `notional`" },
    { name: "trendBars", type: "integer", default: 20, min: 2, max: 500, description: "Momentum filter lookback" },
    { name: "rebalanceDrift", type: "number", default: 0.25, min: 0.01, max: 1, description: "Resize only when off target by this fraction" },
    notional,
  ],
  requiredData: ["closed bars"],
  entry: "Rate of change over `trendBars` positive.",
  exit: "Rate of change not positive.",
  sizing: "`notional` × min(`maxScale`, `targetVol` / realized volatility), resized when it drifts by `rebalanceDrift`.",
  risk: "Smaller in turbulent markets by construction; the position limit still caps it.",
  limitations: ["Volatility estimates lag regime changes", "Long only"],
  warmup: (p) => Math.max(n(p.volBars) + 1, n(p.trendBars) + 1),
  evaluate(input) {
    const id = input.instruments[0];
    const c = closes(input.bars[id]);
    const vol = realizedVol(c, n(input.params.volBars));
    const mom = roc(c, n(input.params.trendBars));
    if (Number.isNaN(vol) || Number.isNaN(mom) || !(vol > 0)) return hold("not enough bars yet");
    const price = c[c.length - 1];
    const scale = Math.min(n(input.params.maxScale), n(input.params.targetVol) / vol);
    const target = mom > 0 ? (n(input.params.notional) * scale) / price : 0;
    const current = input.positions[id] ?? 0;
    const ind = { realizedVol: vol, momentum: mom, scale, targetQty: target };
    if (target === 0) return directional(input, "flat", "momentum not positive", ind);
    const drift = current === 0 ? Infinity : Math.abs(target - current) / target;
    if (drift < n(input.params.rebalanceDrift)) return hold(`within ${(n(input.params.rebalanceDrift) * 100).toFixed(0)}% of target`, ind);
    return { signal: "long", reason: `target ${(scale * 100).toFixed(0)}% of notional at volatility ${(vol * 100).toFixed(3)}%/bar`, indicators: ind, intents: moveTo(id, current, target, "volatility-targeted size") };
  },
};

export const pairs: StrategyDefinition = {
  kind: "stat_arb",
  name: "Statistical arbitrage (pairs)",
  description: "Trades the spread between two related instruments when it stretches far from its recent mean.",
  version: "1.0.0",
  instruments: pair,
  params: [
    { name: "period", type: "integer", default: 60, min: 10, max: 2000, description: "Bars for the spread's mean and deviation" },
    { name: "entryZ", type: "number", default: 2, min: 0.5, max: 10, description: "Spread z-score to enter" },
    { name: "exitZ", type: "number", default: 0.5, min: 0, max: 10, description: "Exit when |z| falls below this" },
    notional,
    allowShort,
  ],
  requiredData: ["closed bars of both instruments on common timestamps"],
  entry: "Spread log(A) − log(B) z-score beyond ±`entryZ`: buy the cheap leg (and short the rich leg when allowed).",
  exit: "|z| below `exitZ`.",
  sizing: "`notional` per leg.",
  risk: "Two venues' balances are separate: each leg needs its own account funds. Hedge ratio fixed at 1.",
  limitations: ["Assumes a stable relationship (hedge ratio 1)", "Long-only mode holds one leg, so it is not market-neutral", "Venue transfer between legs is not modelled"],
  warmup: (p) => n(p.period),
  evaluate(input) {
    const [a, b] = input.instruments;
    const rows = aligned(input.bars[a] ?? [], input.bars[b] ?? []);
    const spread = rows.map(([x, y]) => Math.log(x.close) - Math.log(y.close));
    const z = zscore(spread, n(input.params.period));
    if (Number.isNaN(z)) return hold("not enough aligned bars yet");
    const pa = input.positions[a] ?? 0;
    const pb = input.positions[b] ?? 0;
    const { entryZ, exitZ } = input.params as { entryZ: number; exitZ: number };
    const size = (price: number) => n(input.params.notional) / price;
    const [la, lb] = rows[rows.length - 1];
    const ind = { spreadZ: z, spread: spread[spread.length - 1] };
    const intents: Intent[] = [];
    if ((pa !== 0 || pb !== 0) && Math.abs(z) < exitZ) {
      intents.push(...moveTo(a, pa, 0, `spread z ${z.toFixed(2)} converged`), ...moveTo(b, pb, 0, `spread z ${z.toFixed(2)} converged`));
      return { signal: "flat", reason: `spread converged (|z| ${Math.abs(z).toFixed(2)} < ${exitZ})`, indicators: ind, intents };
    }
    if (pa === 0 && pb === 0 && z < -entryZ) {
      intents.push(...moveTo(a, 0, size(la.close), `A cheap vs B (z ${z.toFixed(2)})`));
      if (input.params.allowShort) intents.push(...moveTo(b, 0, -size(lb.close), `B rich vs A (z ${z.toFixed(2)})`));
      return { signal: "long", reason: `spread z ${z.toFixed(2)} below -${entryZ}`, indicators: ind, intents };
    }
    if (pa === 0 && pb === 0 && z > entryZ) {
      intents.push(...moveTo(b, 0, size(lb.close), `B cheap vs A (z ${z.toFixed(2)})`));
      if (input.params.allowShort) intents.push(...moveTo(a, 0, -size(la.close), `A rich vs B (z ${z.toFixed(2)})`));
      return { signal: "short", reason: `spread z ${z.toFixed(2)} above ${entryZ}`, indicators: ind, intents };
    }
    return hold(`spread z ${z.toFixed(2)}`, ind);
  },
};

export const leadLag: StrategyDefinition = {
  kind: "cross_market",
  name: "Cross-market lead/lag",
  description: "Buys a follower instrument when a leader has moved and the follower has not caught up.",
  version: "1.0.0",
  instruments: { min: 2, max: 2, describe: "[follower (traded), leader (signal only)]" },
  params: [
    { name: "lookback", type: "integer", default: 5, min: 1, max: 200, description: "Bars of return compared" },
    { name: "threshold", type: "number", default: 0.001, min: 0, max: 1, description: "Leader's excess return needed to enter" },
    notional,
  ],
  requiredData: ["closed bars of both instruments on common timestamps"],
  entry: "Leader return minus follower return over `lookback` above `threshold`.",
  exit: "That difference below zero.",
  sizing: "Fixed `notional` in the follower.",
  risk: "Only the follower is traded.",
  limitations: ["Lead/lag relationships are unstable and often arbitraged away within seconds", "Bar resolution limits it"],
  warmup: (p) => n(p.lookback) + 1,
  evaluate(input) {
    const [follower, leader] = input.instruments;
    const rows = aligned(input.bars[follower] ?? [], input.bars[leader] ?? []);
    const k = n(input.params.lookback);
    if (rows.length < k + 1) return hold("not enough aligned bars yet");
    const rf = roc(rows.map((r) => r[0].close), k);
    const rl = roc(rows.map((r) => r[1].close), k);
    const gap = rl - rf;
    const ind = { followerReturn: rf, leaderReturn: rl, gap };
    const pos = input.positions[follower] ?? 0;
    if (pos === 0 && gap > n(input.params.threshold)) return directional({ ...input, instruments: [follower] }, "long", `leader ahead by ${(gap * 100).toFixed(3)}%`, ind);
    if (pos > 0 && gap < 0) return directional({ ...input, instruments: [follower] }, "flat", "follower caught up", ind);
    return hold(`gap ${(gap * 100).toFixed(3)}%`, ind);
  },
};

export const marketMaking: StrategyDefinition = {
  kind: "market_making",
  name: "Market making (simulation)",
  description: "Quotes a bid and an ask around the mid each bar, within an inventory limit.",
  version: "1.0.0",
  instruments: single,
  params: [
    { name: "halfSpreadBps", type: "number", default: 10, min: 0.5, max: 1000, description: "Distance of each quote from the mid, in basis points" },
    { name: "quoteNotional", type: "number", default: 200, min: 1, max: 1_000_000, description: "Size of each quote in the quote currency" },
    { name: "maxInventoryNotional", type: "number", default: 1000, min: 1, max: 10_000_000, description: "Stop bidding above this inventory" },
  ],
  requiredData: ["closed bars", "quotes for fills"],
  entry: "Each bar: a limit bid at mid × (1 − half spread) unless inventory is at its limit.",
  exit: "Each bar: a limit ask at mid × (1 + half spread) for held inventory. Quotes expire after one bar.",
  sizing: "`quoteNotional` per quote.",
  risk: "Inventory risk; adverse selection is not modelled beyond displayed-size participation.",
  limitations: ["Simulation only: real market making needs queue position, sub-second updates and maker rebates", "Uses bar closes as the mid"],
  warmup: () => 1,
  evaluate(input) {
    const id = input.instruments[0];
    const bar = last(input.bars[id]);
    if (!bar) return hold("no bars yet");
    const m = bar.close;
    const h = n(input.params.halfSpreadBps) / 10_000;
    const qty = n(input.params.quoteNotional) / m;
    const inv = input.positions[id] ?? 0;
    const ttlMs = bar.interval;
    const intents: Intent[] = [];
    if (inv * m < n(input.params.maxInventoryNotional)) intents.push({ instrumentId: id, side: "buy", qty, type: "limit", limitPrice: m * (1 - h), reason: "bid quote", ttlMs });
    if (inv > 0) intents.push({ instrumentId: id, side: "sell", qty: Math.min(qty, inv), type: "limit", limitPrice: m * (1 + h), reason: "ask quote", ttlMs, reduceOnly: true });
    return { signal: "quote", reason: `quoting ±${input.params.halfSpreadBps} bps around ${m}`, indicators: { mid: m, inventory: inv }, intents };
  },
};

export const rebalance: StrategyDefinition = {
  kind: "rebalance",
  name: "Portfolio rebalancing",
  description: "Keeps fixed weights across instruments, trading only when a weight drifts past a band.",
  version: "1.0.0",
  instruments: { min: 1, max: 20, describe: "the instruments to hold, in the order of `weights`" },
  params: [
    { name: "weights", type: "json", default: [1], description: "Target weight per instrument (fractions of equity; their sum at most 1)" },
    { name: "band", type: "number", default: 0.05, min: 0.001, max: 1, description: "Rebalance when any weight is off by more than this" },
  ],
  requiredData: ["closed bars of every instrument"],
  entry: "Any instrument's weight off target by more than `band`.",
  exit: "Same rule: trades every instrument back to its weight.",
  sizing: "Equity × weight ÷ price.",
  risk: "Balances on different venues are not fungible; equity is the assignment account's only.",
  limitations: ["Uses bar closes as prices", "Weights are static"],
  warmup: () => 1,
  evaluate(input) {
    const weights = input.params.weights as number[];
    if (!Array.isArray(weights) || weights.length !== input.instruments.length) return hold("weights must list one weight per instrument");
    if (weights.reduce((a, b) => a + b, 0) > 1 + 1e-9) return hold("weights sum above 1");
    const prices = input.instruments.map((id) => last(input.bars[id])?.close);
    if (prices.some((p) => !p)) return hold("waiting for a bar of every instrument");
    const eq = input.equity;
    if (!(eq > 0)) return hold("no equity");
    const actual = input.instruments.map((id, i) => ((input.positions[id] ?? 0) * prices[i]!) / eq);
    const offs = actual.map((w, i) => Math.abs(w - weights[i]));
    const ind: Record<string, number> = { maxDrift: Math.max(...offs) };
    if (Math.max(...offs) <= n(input.params.band)) return hold(`all weights within ${n(input.params.band) * 100}%`, ind);
    const intents = input.instruments.flatMap((id, i) => moveTo(id, input.positions[id] ?? 0, (eq * weights[i]) / prices[i]!, `rebalance to ${(weights[i] * 100).toFixed(1)}%`));
    return { signal: "long", reason: `a weight drifted ${(Math.max(...offs) * 100).toFixed(1)}% from target`, indicators: ind, intents };
  },
};

/** User-defined strategies: entry and exit rules written as data, evaluated with the indicators above. */
type Operand = number | { ind: "close" | "sma" | "ema" | "rsi" | "roc" | "zscore" | "atr" | "stdev" | "high" | "low"; n?: number };
interface Condition {
  left: Operand;
  op: ">" | "<" | ">=" | "<=";
  right: Operand;
}

function operand(o: Operand, bars: Bar[]): number {
  if (typeof o === "number") return o;
  const c = closes(bars);
  const k = o.n ?? 14;
  switch (o.ind) {
    case "close": return c[c.length - 1] ?? NaN;
    case "sma": return sma(c, k);
    case "ema": return ema(c, k);
    case "rsi": return rsi(c, k);
    case "roc": return roc(c, k);
    case "zscore": return zscore(c, k);
    case "atr": return atr(bars, k);
    case "stdev": return stdev(logReturns(c), k);
    case "high": return highestBefore(bars, k);
    case "low": return lowestBefore(bars, k);
    default: return NaN;
  }
}

function holds(c: Condition, bars: Bar[]): boolean | null {
  const l = operand(c.left, bars);
  const r = operand(c.right, bars);
  if (Number.isNaN(l) || Number.isNaN(r)) return null;
  return c.op === ">" ? l > r : c.op === "<" ? l < r : c.op === ">=" ? l >= r : l <= r;
}

const describeOp = (o: Operand) => (typeof o === "number" ? String(o) : `${o.ind}${o.n ? `(${o.n})` : ""}`);

export const rules: StrategyDefinition = {
  kind: "rules",
  name: "Rules (user-defined)",
  description: "Your own entry and exit conditions over standard indicators, written as data and versioned like code.",
  version: "1.0.0",
  instruments: single,
  params: [
    { name: "entry", type: "json", default: [{ left: { ind: "close" }, op: ">", right: { ind: "sma", n: 20 } }], description: "All must hold to enter" },
    { name: "exit", type: "json", default: [{ left: { ind: "close" }, op: "<", right: { ind: "sma", n: 20 } }], description: "Any one exits" },
    { name: "warmupBars", type: "integer", default: 30, min: 1, max: 2000, description: "Bars before the first decision" },
    notional,
  ],
  requiredData: ["closed bars"],
  entry: "Every `entry` condition holds while flat.",
  exit: "Any `exit` condition holds while long.",
  sizing: "Fixed `notional`.",
  risk: "Standard checks.",
  limitations: ["Long only", "Indicators: close, sma, ema, rsi, roc, zscore, atr, stdev, high, low"],
  warmup: (p) => n(p.warmupBars),
  evaluate(input) {
    const id = input.instruments[0];
    const bars = input.bars[id];
    const entry = input.params.entry as Condition[];
    const exit = input.params.exit as Condition[];
    if (!Array.isArray(entry) || !Array.isArray(exit)) return hold("entry and exit must be lists of conditions");
    const pos = input.positions[id] ?? 0;
    const text = (c: Condition) => `${describeOp(c.left)} ${c.op} ${describeOp(c.right)}`;
    if (pos > 0) {
      const hit = exit.find((c) => holds(c, bars) === true);
      return hit ? directional(input, "flat", `exit rule: ${text(hit)}`, {}) : hold("no exit rule holds");
    }
    const results = entry.map((c) => holds(c, bars));
    if (results.some((r) => r === null)) return hold("not enough bars for every rule");
    return results.every(Boolean) ? directional(input, "long", `entry rules: ${entry.map(text).join(" and ")}`, {}) : hold("entry rules not all met");
  },
};

export const STRATEGIES: Record<string, StrategyDefinition> = Object.fromEntries(
  [momentum, meanReversion, trendFollowing, breakout, volatilityTarget, pairs, leadLag, marketMaking, rebalance, rules].map((d) => [d.kind, d]),
);
