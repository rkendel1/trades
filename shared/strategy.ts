/**
 * The strategy runtime contract. A strategy is a pure function of closed bars, current positions, parameters and
 * its own carried state. It has no clock, no I/O and no venue: the same call serves live streams and replays.
 * Its output is intents (proposals); it never places, sizes past, or authorizes an order itself.
 */
import type { Bar, Intent } from "./types.js";

export interface ParamSpec {
  name: string;
  type: "number" | "integer" | "boolean" | "json";
  default: unknown;
  min?: number;
  max?: number;
  description: string;
}

export interface StrategyInput {
  /** Close time of the newest bar: the moment of the decision. */
  now: number;
  instruments: string[];
  /** Closed bars only, oldest first, at most `warmup` + a margin per instrument. */
  bars: Record<string, Bar[]>;
  /** Signed quantity held per instrument by this assignment's account. */
  positions: Record<string, number>;
  /** Capital the assignment manages, in the quote currency (cash + marked positions of its account). */
  equity: number;
  params: Record<string, unknown>;
  state: Record<string, unknown>;
}

export type Signal = "long" | "short" | "flat" | "hold" | "quote";

export interface StrategyOutput {
  signal: Signal;
  reason: string;
  /** The numbers the decision was made on: evidence, recorded with the decision. */
  indicators: Record<string, number>;
  intents: Intent[];
  state?: Record<string, unknown>;
}

export interface StrategyDefinition {
  kind: string;
  name: string;
  description: string;
  version: string;
  instruments: { min: number; max: number; describe: string };
  params: ParamSpec[];
  requiredData: string[];
  entry: string;
  exit: string;
  sizing: string;
  risk: string;
  limitations: string[];
  /** Closed bars needed before the first decision. */
  warmup(params: Record<string, unknown>): number;
  evaluate(input: StrategyInput): StrategyOutput;
}

/** Fill defaults, check types and bounds, refuse unknown names. Throws an Error naming the problem. */
export function resolveParams(def: StrategyDefinition, given: Record<string, unknown> = {}): Record<string, unknown> {
  const known = new Set(def.params.map((p) => p.name));
  for (const name of Object.keys(given)) if (!known.has(name)) throw new Error(`${def.kind} has no parameter "${name}"`);
  const out: Record<string, unknown> = {};
  for (const p of def.params) {
    const v = given[p.name] === undefined ? p.default : given[p.name];
    if (p.type === "number" || p.type === "integer") {
      if (typeof v !== "number" || !Number.isFinite(v)) throw new Error(`${p.name} must be a number`);
      if (p.type === "integer" && !Number.isInteger(v)) throw new Error(`${p.name} must be a whole number`);
      if (p.min !== undefined && v < p.min) throw new Error(`${p.name} must be at least ${p.min}`);
      if (p.max !== undefined && v > p.max) throw new Error(`${p.name} must be at most ${p.max}`);
    } else if (p.type === "boolean") {
      if (typeof v !== "boolean") throw new Error(`${p.name} must be true or false`);
    }
    out[p.name] = v;
  }
  return out;
}

export const last = (bars: Bar[] | undefined) => (bars && bars.length ? bars[bars.length - 1] : undefined);

/**
 * Move from the current position to a target state. Strategies that hold "long a fixed notional" call this only
 * when the state changes (flat → long, long → flat), so a moving price never causes a stream of tiny re-sizings.
 */
export function moveTo(instrumentId: string, current: number, target: number, reason: string): Intent[] {
  const delta = target - current;
  if (Math.abs(delta) < 1e-12) return [];
  const reduceOnly = target === 0 || (Math.sign(target) === Math.sign(current) && Math.abs(target) < Math.abs(current));
  return [{ instrumentId, side: delta > 0 ? "buy" : "sell", qty: Math.abs(delta), type: "market", reason, reduceOnly }];
}

/** Bars of several instruments aligned on common start times (pairs and cross-market strategies). */
export function aligned(a: Bar[], b: Bar[]): Array<[Bar, Bar]> {
  const byStart = new Map(b.map((x) => [x.start, x] as const));
  const out: Array<[Bar, Bar]> = [];
  for (const x of a) {
    const y = byStart.get(x.start);
    if (y) out.push([x, y]);
  }
  return out;
}
