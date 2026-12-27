/** Technical indicators over closed bars. Pure; each returns NaN when there is not enough data (never a guess). */
import type { Bar } from "./types.js";

export const closes = (bars: Bar[]) => bars.map((b) => b.close);

export function sma(values: number[], n: number): number {
  if (n <= 0 || values.length < n) return NaN;
  let sum = 0;
  for (let i = values.length - n; i < values.length; i++) sum += values[i];
  return sum / n;
}

export function ema(values: number[], n: number): number {
  if (n <= 0 || values.length < n) return NaN;
  const k = 2 / (n + 1);
  let e = sma(values.slice(0, n), n);
  for (let i = n; i < values.length; i++) e = values[i] * k + e * (1 - k);
  return e;
}

export function stdev(values: number[], n: number): number {
  if (n <= 1 || values.length < n) return NaN;
  const m = sma(values, n);
  let ss = 0;
  for (let i = values.length - n; i < values.length; i++) ss += (values[i] - m) ** 2;
  return Math.sqrt(ss / (n - 1));
}

export function zscore(values: number[], n: number): number {
  const sd = stdev(values, n);
  if (!(sd > 0)) return NaN;
  return (values[values.length - 1] - sma(values, n)) / sd;
}

/** Rate of change over n bars, as a fraction. */
export function roc(values: number[], n: number): number {
  if (values.length < n + 1) return NaN;
  const past = values[values.length - 1 - n];
  return past > 0 ? values[values.length - 1] / past - 1 : NaN;
}

export function rsi(values: number[], n: number): number {
  if (values.length < n + 1) return NaN;
  let gain = 0;
  let loss = 0;
  for (let i = values.length - n; i < values.length; i++) {
    const d = values[i] - values[i - 1];
    if (d > 0) gain += d;
    else loss -= d;
  }
  if (loss === 0) return 100;
  const rs = gain / n / (loss / n);
  return 100 - 100 / (1 + rs);
}

/** Highest high / lowest low of the n bars *before* the last one (a breakout compares the last bar to these). */
export function highestBefore(bars: Bar[], n: number): number {
  if (bars.length < n + 1) return NaN;
  let h = -Infinity;
  for (let i = bars.length - 1 - n; i < bars.length - 1; i++) h = Math.max(h, bars[i].high);
  return h;
}

export function lowestBefore(bars: Bar[], n: number): number {
  if (bars.length < n + 1) return NaN;
  let l = Infinity;
  for (let i = bars.length - 1 - n; i < bars.length - 1; i++) l = Math.min(l, bars[i].low);
  return l;
}

export function atr(bars: Bar[], n: number): number {
  if (bars.length < n + 1) return NaN;
  let sum = 0;
  for (let i = bars.length - n; i < bars.length; i++) {
    const prev = bars[i - 1].close;
    const b = bars[i];
    sum += Math.max(b.high - b.low, Math.abs(b.high - prev), Math.abs(b.low - prev));
  }
  return sum / n;
}

export function logReturns(values: number[]): number[] {
  const out: number[] = [];
  for (let i = 1; i < values.length; i++) if (values[i - 1] > 0 && values[i] > 0) out.push(Math.log(values[i] / values[i - 1]));
  return out;
}

/** Standard deviation of the last n log returns (per bar). */
export function realizedVol(values: number[], n: number): number {
  return stdev(logReturns(values), n);
}
