/**
 * Backtests over stored bars (live bars built from trades, or imported history), through shared/backtest.ts: the
 * same strategy step and risk engine the live pipeline uses. Each result keeps the fingerprint of every input, and
 * `backtests.reproduce` re-runs one to show it gives the same answer.
 */
import { fail, s } from "@feltdb/feltkit";
import type { MutationCtx } from "@feltdb/feltkit";
import { runBacktest, type BacktestResult } from "../shared/backtest.js";
import { DEFAULT_LIMITS, type RiskLimits } from "../shared/risk.js";
import { DEFAULT_ASSUMPTIONS, type SimAssumptions } from "../shared/simvenue.js";
import { resolveParams } from "../shared/strategy.js";
import { STRATEGIES } from "../shared/strategies.js";
import type { Bar } from "../shared/types.js";
import { app, backtests, bars, revisions, strategies } from "./app.js";
import { actorOf, bump, record, requireInstrument, toInstrument } from "./_util.js";

const MAX_BARS = 20_000;

async function loadBars(ctx: MutationCtx, key: string, interval: number, from: number, to: number): Promise<Bar[]> {
  const out: Bar[] = [];
  let cursor: string | undefined;
  do {
    const page = await ctx.db.query(bars, { where: [{ field: "instrumentKey", eq: key }, { field: "interval", eq: interval }, { field: "start", gte: from }, { field: "start", lte: to }], orderBy: [{ field: "start", direction: "asc" }], limit: 1000, ...(cursor ? { cursor } : {}) });
    for (const b of page.records) if (b.closed) out.push({ instrumentId: key, interval: b.interval, start: b.start, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume, trades: b.trades });
    cursor = page.nextCursor;
    if (out.length > MAX_BARS) fail("FAILED_PRECONDITION", `More than ${MAX_BARS} bars for ${key} in that range: narrow it.`);
  } while (cursor);
  return out;
}

const summarize = (r: BacktestResult) => {
  const rejections = new Map<string, number>();
  for (const o of r.orders.filter((x) => !x.approved)) for (const reason of o.reasons.slice(0, 1)) rejections.set(reason.replace(/[0-9.]+/g, "#"), (rejections.get(reason.replace(/[0-9.]+/g, "#")) ?? 0) + 1);
  const bySignal: Record<string, number> = {};
  for (const d of r.decisions) bySignal[d.signal] = (bySignal[d.signal] ?? 0) + 1;
  return {
    orders: { total: r.orders.length, approved: r.orders.filter((o) => o.approved).length, rejected: r.orders.filter((o) => !o.approved).length, topRejections: [...rejections.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([reason, count]) => ({ reason, count })) },
    decisions: { total: r.decisions.length, bySignal },
  };
};

const finite = (m: Record<string, unknown>) => Object.fromEntries(Object.entries(m).map(([k, v]) => [k, typeof v === "number" && !Number.isFinite(v) ? (v > 0 ? "Infinity" : "-Infinity") : v]));

interface Spec {
  name: string;
  kind: string;
  params: Record<string, unknown>;
  instruments: string[];
  interval: number;
  from: number;
  to: number;
  startingCash: number;
  assumptions: SimAssumptions;
  limits: RiskLimits;
  strategyId?: string;
  revisionId?: string;
}

async function execute(ctx: MutationCtx, spec: Spec) {
  const def = STRATEGIES[spec.kind];
  if (!def) fail("INVALID_ARGUMENT", `Unknown strategy kind ${spec.kind}`);
  let params: Record<string, unknown>;
  try {
    params = resolveParams(def, spec.params);
  } catch (e) {
    fail("INVALID_ARGUMENT", (e as Error).message);
  }
  const ins = await Promise.all(spec.instruments.map(async (k) => toInstrument(await requireInstrument(ctx, k))));
  const series: Record<string, Bar[]> = {};
  for (const k of spec.instruments) series[k] = await loadBars(ctx, k, spec.interval, spec.from, spec.to);
  const total = Object.values(series).reduce((n, b) => n + b.length, 0);
  if (series[spec.instruments[0]].length < def.warmup(params) + 2) fail("FAILED_PRECONDITION", `Only ${series[spec.instruments[0]].length} bars of ${spec.instruments[0]} in that range; ${def.name} needs more than ${def.warmup(params) + 1}. Import history first.`);
  const t0 = Date.now();
  const result = runBacktest({ strategy: def, params, instruments: ins, bars: series, startingCash: spec.startingCash, assumptions: spec.assumptions, limits: spec.limits });
  return { def, params, result, total, durationMs: Date.now() - t0 };
}

const Assumptions = s.object({ takerFeeBps: s.optional(s.number({ minimum: 0 })), makerFeeBps: s.optional(s.number({ minimum: 0 })), slippageBps: s.optional(s.number({ minimum: 0 })), latencyMs: s.optional(s.number({ minimum: 0 })), maxParticipation: s.optional(s.number({ minimum: 0, maximum: 1 })), partialFills: s.optional(s.boolean()), spreadBps: s.optional(s.number({ minimum: 0 })) });

export const run = app.mutation({
  access: "backtests.run",
  args: {
    revisionId: s.optional(s.string()),
    kind: s.optional(s.string()),
    params: s.optional(s.record(s.unknown())),
    instruments: s.optional(s.array(s.string(), { minItems: 1, maxItems: 20 })),
    from: s.optional(s.number()),
    to: s.optional(s.number()),
    interval: s.optional(s.integer({ minimum: 1000 })),
    startingCash: s.optional(s.number({ minimum: 1 })),
    assumptions: s.optional(Assumptions),
    limits: s.optional(s.record(s.union([s.number(), s.boolean()]))),
    name: s.optional(s.string({ maxLength: 160 })),
  },
  returns: s.string(),
  capability: { name: "backtests.run", description: "Backtest a strategy revision (or a kind with parameters) over stored bars, with stated fees, spread, slippage, latency and liquidity. Returns the backtest id. Results are not a promise of future performance." },
  handler: async (ctx, a) => {
    let kind = a.kind;
    let params = a.params ?? {};
    let instrumentKeys = a.instruments;
    let interval = a.interval ?? 60_000;
    let strategyId: string | undefined;
    if (a.revisionId) {
      const rev = await ctx.db.get(revisions, a.revisionId);
      if (!rev) fail("NOT_FOUND", "No such revision.");
      kind = rev.kind;
      params = { ...(rev.params as Record<string, unknown>), ...(a.params ?? {}) };
      instrumentKeys = a.instruments ?? rev.instruments;
      interval = a.interval ?? rev.interval;
      strategyId = rev.strategyId;
    }
    if (!kind || !instrumentKeys) fail("INVALID_ARGUMENT", "Give a revisionId, or a kind and instruments.");
    const spec: Spec = {
      name: a.name ?? `${kind} on ${instrumentKeys.join(", ")}`,
      kind,
      params,
      instruments: instrumentKeys,
      interval,
      from: a.from ?? 0,
      to: a.to ?? Date.now(),
      startingCash: a.startingCash ?? 10_000,
      assumptions: { ...DEFAULT_ASSUMPTIONS, ...(a.assumptions ?? {}) },
      limits: { ...DEFAULT_LIMITS, ...((a.limits ?? {}) as Partial<RiskLimits>) },
      ...(strategyId ? { strategyId } : {}),
      ...(a.revisionId ? { revisionId: a.revisionId } : {}),
    };
    const { def, params: resolved, result, total, durationMs } = await execute(ctx, spec);
    const series0 = result.curve;
    const id = await ctx.db.insert(backtests, {
      name: spec.name,
      ...(spec.strategyId ? { strategyId: spec.strategyId } : {}),
      ...(spec.revisionId ? { revisionId: spec.revisionId } : {}),
      kind: def.kind,
      kindVersion: def.version,
      params: resolved,
      instruments: spec.instruments,
      interval: spec.interval,
      from: series0[0]?.t ?? spec.from,
      to: series0[series0.length - 1]?.t ?? spec.to,
      bars: total,
      startingCash: spec.startingCash,
      assumptions: { ...spec.assumptions },
      limits: { ...spec.limits },
      fingerprint: result.fingerprint,
      datasetFingerprint: result.datasetFingerprint,
      metrics: finite({ ...result.metrics }),
      curve: result.curve.slice(0, 500),
      trips: result.trips.slice(-500).map((t) => ({ ...t })),
      ...summarize(result),
      assumptionsStated: result.assumptionsStated,
      durationMs,
      requestedBy: actorOf(ctx),
      createdAt: Date.now(),
    });
    await record(ctx, "strategy", spec.strategyId ?? def.kind, "backtest.completed", { backtest: id, strategy: `${def.kind}@${def.version}`, fingerprint: result.fingerprint, bars: total, totalReturn: result.metrics.totalReturn, trades: result.metrics.trades, causation: spec.revisionId ?? null });
    await bump(ctx, "backtests", 1);
    await bump(ctx, "backtests.bars", total);
    return id;
  },
});

export const reproduce = app.mutation({
  access: "backtests.run",
  args: { backtestId: s.string() },
  returns: s.object({ reproduced: s.boolean(), fingerprint: s.string(), originalFingerprint: s.string(), differences: s.array(s.string()) }),
  capability: { name: "backtests.reproduce", description: "Re-run a stored backtest from its recorded inputs and compare: same fingerprint and same metrics, or the differences." },
  handler: async (ctx, { backtestId }) => {
    const b = await ctx.db.get(backtests, backtestId);
    if (!b) fail("NOT_FOUND", "No such backtest.");
    const interval = b.interval;
    const { result } = await execute(ctx, { name: b.name, kind: b.kind, params: b.params as Record<string, unknown>, instruments: b.instruments, interval, from: b.from - interval, to: b.to - interval, startingCash: b.startingCash, assumptions: b.assumptions as unknown as SimAssumptions, limits: b.limits as unknown as RiskLimits });
    const differences: string[] = [];
    if (b.kindVersion !== STRATEGIES[b.kind].version) differences.push(`strategy definition changed: ${b.kindVersion} → ${STRATEGIES[b.kind].version}`);
    if (result.fingerprint !== b.fingerprint) differences.push("inputs differ (dataset, parameters, assumptions or limits)");
    const now = finite({ ...result.metrics }) as Record<string, unknown>;
    for (const [k, v] of Object.entries(b.metrics)) if (JSON.stringify(now[k]) !== JSON.stringify(v)) differences.push(`${k}: ${JSON.stringify(v)} → ${JSON.stringify(now[k])}`);
    return { reproduced: differences.length === 0, fingerprint: result.fingerprint, originalFingerprint: b.fingerprint, differences };
  },
});

export const list = app.query({
  access: "trading.read",
  args: { strategyId: s.optional(s.string()), limit: s.optional(s.integer({ minimum: 1, maximum: 200 })) },
  returns: s.array(s.doc(backtests).omit("curve", "trips")),
  capability: { name: "backtests.list", description: "Backtests, newest first, with metrics, rejection summary and input fingerprints." },
  handler: async (ctx, { strategyId, limit }) => {
    const rows = await ctx.db.find(backtests, strategyId ? { strategyId } : {}, { orderBy: [{ field: "createdAt", direction: "desc" }], limit: limit ?? 50 });
    return rows.map(({ curve: _c, trips: _t, ...r }) => r);
  },
});

export const get = app.query({
  access: "trading.read",
  args: { id: s.string() },
  returns: s.nullable(s.doc(backtests)),
  capability: { name: "backtests.get", description: "One backtest in full: metrics, equity curve, round trips, assumptions." },
  handler: async (ctx, { id }) => (await ctx.db.get(backtests, id)) ?? null,
});

export const compare = app.query({
  access: "trading.read",
  args: { ids: s.array(s.string(), { minItems: 2, maxItems: 10 }) },
  returns: s.object({ rows: s.array(s.object({ id: s.string(), name: s.string(), strategy: s.string(), metrics: s.record(s.unknown()), sameDataset: s.boolean() })), caution: s.string() }),
  capability: { name: "backtests.compare", description: "Compare backtests side by side, flagging which ran on the same dataset (only those are directly comparable)." },
  handler: async (ctx, { ids }) => {
    const rows = (await Promise.all(ids.map((id) => ctx.db.get(backtests, id)))).filter((b) => b !== null);
    const first = rows[0]?.datasetFingerprint;
    return {
      rows: rows.map((b) => ({ id: b.id, name: b.name, strategy: `${b.kind}@${b.kindVersion}`, metrics: b.metrics, sameDataset: b.datasetFingerprint === first })),
      caution: "Small samples, a single period and selection among many runs all overstate results. A backtest is evidence about the past under stated assumptions, not a forecast.",
    };
  },
});

export const strategyNames = app.query({
  access: "trading.read",
  returns: s.array(s.object({ id: s.string(), name: s.string() })),
  handler: async (ctx) => (await ctx.db.find(strategies, {})).map((x) => ({ id: x.id, name: x.name })),
});
