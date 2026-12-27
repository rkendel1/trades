/**
 * One strategy step. The live pipeline (feltkit/_pipeline.ts) and the backtester (shared/backtest.ts) both call
 * exactly this, so a replay feeds the same runtime a live stream does.
 */
import type { StrategyDefinition, StrategyOutput } from "./strategy.js";
import type { Bar, Intent } from "./types.js";

export const WINDOW_MARGIN = 5;

export interface StepInput {
  now: number;
  instruments: string[];
  /** Closed bars, oldest first; trimmed here to what the strategy may look at. */
  bars: Record<string, Bar[]>;
  positions: Record<string, number>;
  equity: number;
  params: Record<string, unknown>;
  state: Record<string, unknown>;
}

/** Bars each instrument needs to be kept for this strategy (window the store keeps per instrument). */
export const windowFor = (def: StrategyDefinition, params: Record<string, unknown>) => def.warmup(params) + WINDOW_MARGIN;

export function step(def: StrategyDefinition, input: StepInput): StrategyOutput {
  const w = windowFor(def, input.params);
  const bars: Record<string, Bar[]> = {};
  for (const id of input.instruments) bars[id] = (input.bars[id] ?? []).filter((b) => b.start + b.interval <= input.now).slice(-w);
  try {
    const out = def.evaluate({ ...input, bars });
    // A strategy may only propose for the instruments it was assigned, with positive finite quantities.
    const intents = out.intents.filter((i) => input.instruments.includes(i.instrumentId) && Number.isFinite(i.qty) && i.qty > 0);
    return { ...out, intents };
  } catch (error) {
    return { signal: "hold", reason: `strategy error: ${error instanceof Error ? error.message : String(error)}`, indicators: {}, intents: [] };
  }
}

/** The same intent always gets the same key: what the duplicate-order guard compares. */
export const intentKey = (assignmentId: string, def: Pick<StrategyDefinition, "kind" | "version">, barStart: number, intent: Pick<Intent, "instrumentId" | "side" | "type">) =>
  `${assignmentId}:${def.kind}@${def.version}:${barStart}:${intent.instrumentId}:${intent.side}:${intent.type}`;
