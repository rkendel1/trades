/** Performance metrics from an equity curve and round trips. Definitions are stated, not implied. */

export interface EquityPoint {
  t: number;
  equity: number;
  /** Gross notional held at this point. */
  exposure: number;
}

export interface RoundTrip {
  instrumentId: string;
  side: "long" | "short";
  openedAt: number;
  closedAt: number;
  /** Realized P&L of the trip, fees included. */
  pnl: number;
}

export interface Metrics {
  startEquity: number;
  endEquity: number;
  totalReturn: number;
  /** Compounded to a 365-day year from the elapsed time. Meaningless for short samples: see `sampleWarning`. */
  annualizedReturn: number;
  maxDrawdown: number;
  /** Mean / standard deviation of per-period returns × √(periods per year); risk-free rate 0. */
  sharpe: number;
  /** As Sharpe, with downside deviation (returns below 0) in the denominator. */
  sortino: number;
  trades: number;
  winRate: number;
  /** Gross profit of winning trips / gross loss of losing trips. */
  profitFactor: number;
  averageHoldingMs: number;
  /** Share of periods with any position. */
  exposure: number;
  /** Traded notional / average equity. */
  turnover: number;
  fees: number;
  realizedPnl: number;
  unrealizedPnl: number;
  periods: number;
  sampleWarning?: string;
}

const YEAR_MS = 365 * 24 * 3_600_000;

export function computeMetrics(curve: EquityPoint[], trips: RoundTrip[], extra: { periodMs: number; tradedNotional: number; fees: number; realizedPnl: number; unrealizedPnl: number }): Metrics {
  const start = curve[0]?.equity ?? 0;
  const end = curve[curve.length - 1]?.equity ?? start;
  const elapsed = curve.length > 1 ? curve[curve.length - 1].t - curve[0].t : 0;
  const totalReturn = start > 0 ? end / start - 1 : 0;
  const annualizedReturn = elapsed > 0 && start > 0 && end > 0 ? Math.pow(end / start, YEAR_MS / elapsed) - 1 : 0;

  let peak = -Infinity;
  let maxDrawdown = 0;
  for (const p of curve) {
    peak = Math.max(peak, p.equity);
    if (peak > 0) maxDrawdown = Math.max(maxDrawdown, 1 - p.equity / peak);
  }

  const rets: number[] = [];
  for (let i = 1; i < curve.length; i++) if (curve[i - 1].equity > 0) rets.push(curve[i].equity / curve[i - 1].equity - 1);
  const mean = rets.length ? rets.reduce((a, b) => a + b, 0) / rets.length : 0;
  const sd = rets.length > 1 ? Math.sqrt(rets.reduce((s, r) => s + (r - mean) ** 2, 0) / (rets.length - 1)) : 0;
  const downside = rets.length > 1 ? Math.sqrt(rets.reduce((s, r) => s + Math.min(0, r) ** 2, 0) / (rets.length - 1)) : 0;
  const annualizer = Math.sqrt(YEAR_MS / Math.max(1, extra.periodMs));
  const sharpe = sd > 0 ? (mean / sd) * annualizer : 0;
  const sortino = downside > 0 ? (mean / downside) * annualizer : 0;

  const wins = trips.filter((t) => t.pnl > 0);
  const losses = trips.filter((t) => t.pnl <= 0);
  const grossWin = wins.reduce((s, t) => s + t.pnl, 0);
  const grossLoss = -losses.reduce((s, t) => s + t.pnl, 0);
  const avgEquity = curve.length ? curve.reduce((s, p) => s + p.equity, 0) / curve.length : 0;

  const m: Metrics = {
    startEquity: start,
    endEquity: end,
    totalReturn,
    annualizedReturn,
    maxDrawdown,
    sharpe,
    sortino,
    trades: trips.length,
    winRate: trips.length ? wins.length / trips.length : 0,
    profitFactor: grossLoss > 0 ? grossWin / grossLoss : grossWin > 0 ? Infinity : 0,
    averageHoldingMs: trips.length ? trips.reduce((s, t) => s + (t.closedAt - t.openedAt), 0) / trips.length : 0,
    exposure: curve.length ? curve.filter((p) => p.exposure > 0).length / curve.length : 0,
    turnover: avgEquity > 0 ? extra.tradedNotional / avgEquity : 0,
    fees: extra.fees,
    realizedPnl: extra.realizedPnl,
    unrealizedPnl: extra.unrealizedPnl,
    periods: curve.length,
  };
  if (trips.length < 30 || elapsed < 30 * 24 * 3_600_000) m.sampleWarning = `${trips.length} round trips over ${(elapsed / 86_400_000).toFixed(1)} days: too small a sample to judge a strategy; annualized figures are extrapolations`;
  return m;
}
