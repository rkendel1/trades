/**
 * Retention: what is kept, and for how long.
 *
 *   stream     quotes and trades                          never stored; they flow through market.ingest
 *   state      latest quote per instrument, stream cursors, overwritten in place (one record each)
 *              provider health, the open bar
 *   rolling    closed live bars                           purged after `liveBarDays` (default 14)
 *              equity points                              per minute for `valuationMinuteDays` (7), then hourly
 *                                                         for `valuationHourlyDays` (365), then purged
 *   evidence   acting decisions (with their input bars), risk verdicts, orders, fills, positions, strategies and
 *              revisions, limits, backtests, recommendations, evidence snapshots, the trail      kept
 *   pinned     imported history (bars with a dataset)     kept until the dataset is removed
 *
 * Purging is incremental and bounded: `market.ingest` purges at most PURGE_BUDGET expired records each time a bar
 * closes (about once a minute), so no single transaction grows with the backlog and no scheduler is needed (an
 * AppBoundry artifact has none). `retention.purge` lets an operator catch up a backlog in larger steps.
 * FeltDB's own operation journal is bounded separately (`history.retainOperations` in app.ts).
 */
import { s } from "@feltdb/feltkit";
import type { MutationCtx, QueryCtx } from "@feltdb/feltkit";
import { app, bars, controls, decisions, fills, observations, orders, proposals, quotes, valuations } from "./app.js";
import { actorOf, ensureControls, readControls, record } from "./_util.js";

export const DEFAULT_RETENTION = { liveBarDays: 14, valuationMinuteDays: 7, valuationHourlyDays: 365 };
export const PURGE_BUDGET = 500;
const DAY = 86_400_000;
const HOUR = 3_600_000;

export async function retentionOf(ctx: QueryCtx | MutationCtx) {
  return { ...DEFAULT_RETENTION, ...((await readControls(ctx))?.retention ?? {}) };
}

export interface PurgeResult {
  liveBars: number;
  minuteValuations: number;
  hourlyValuations: number;
  complete: boolean;
}

/** Delete at most `budget` expired rolling records, oldest first. `complete` says whether anything expired is left. */
export async function purgeExpired(ctx: MutationCtx, now: number, budget = PURGE_BUDGET): Promise<PurgeResult> {
  const r = await retentionOf(ctx);
  const out: PurgeResult = { liveBars: 0, minuteValuations: 0, hourlyValuations: 0, complete: true };
  let left = budget;

  // Live bars (built from the stream). Imported history (source "provider") is pinned to its dataset.
  const barCutoff = now - r.liveBarDays * DAY;
  const oldBars = (await ctx.db.query(bars, { where: [{ field: "source", eq: "trades" }, { field: "start", lt: barCutoff }], orderBy: [{ field: "start", direction: "asc" }], limit: left + 1 })).records;
  for (const b of oldBars.slice(0, left)) await ctx.db.delete(bars, b.id);
  out.liveBars = Math.min(oldBars.length, left);
  if (oldBars.length > left) out.complete = false;
  left -= out.liveBars;
  if (left <= 0) return { ...out, complete: false };

  // Equity points. Hourly ones past their window go first; then minute points age into hourly (the point on each
  // hour is kept). A cursor records how far downsampling has gone, so kept hourly points are never rescanned.
  const hourlyCutoff = now - r.valuationHourlyDays * DAY;
  const expired = (await ctx.db.query(valuations, { where: [{ field: "t", lt: hourlyCutoff }], orderBy: [{ field: "t", direction: "asc" }], limit: left + 1 })).records;
  for (const v of expired.slice(0, left)) await ctx.db.delete(valuations, v.id);
  out.hourlyValuations = Math.min(expired.length, left);
  if (expired.length > left) out.complete = false;
  left -= out.hourlyValuations;
  if (left <= 0) return { ...out, complete: false };

  const minuteCutoff = now - r.valuationMinuteDays * DAY;
  const c = await ensureControls(ctx);
  const from = Math.max(c.valuationsDownsampledThrough ?? 0, hourlyCutoff);
  const page = (await ctx.db.query(valuations, { where: [{ field: "t", gte: from }, { field: "t", lt: minuteCutoff }], orderBy: [{ field: "t", direction: "asc" }], limit: left })).records;
  let through = from;
  for (const v of page) {
    if (v.t % HOUR !== 0) {
      await ctx.db.delete(valuations, v.id);
      out.minuteValuations++;
    }
    through = v.t;
  }
  // Several accounts share a timestamp: only move the cursor past a time once the whole page was processed.
  if (page.length === left) {
    out.complete = false;
    through = page[page.length - 1].t; // resume at this t (gte): its remaining points are re-read, deleted ones are gone
  } else {
    through = minuteCutoff;
  }
  if (through !== c.valuationsDownsampledThrough) await ctx.db.patch(controls, c.id, { valuationsDownsampledThrough: through });
  return out;
}

const Retention = s.object({ liveBarDays: s.number({ minimum: 1, maximum: 3650 }), valuationMinuteDays: s.number({ minimum: 1, maximum: 365 }), valuationHourlyDays: s.number({ minimum: 1, maximum: 3650 }) });

export const status = app.query({
  access: "trading.read",
  returns: s.object({
    windows: Retention,
    stored: s.object({ quotes: s.integer(), liveBars: s.integer(), importedBars: s.integer(), valuations: s.integer(), evidenceSnapshots: s.integer(), decisions: s.integer(), proposals: s.integer(), orders: s.integer(), fills: s.integer() }),
    oldestLiveBar: s.optional(s.number()),
    journal: s.string(),
    policy: s.array(s.string()),
  }),
  capability: { name: "retention.status", description: "What is stored, how much of it, and how long each kind of data is kept. Market ticks are streamed, not stored." },
  handler: async (ctx) => {
    const [oldest] = (await ctx.db.query(bars, { where: [{ field: "source", eq: "trades" }], orderBy: [{ field: "start", direction: "asc" }], limit: 1 })).records;
    const w = await retentionOf(ctx);
    return {
      windows: w,
      stored: {
        quotes: await ctx.db.count(quotes, {}),
        liveBars: await ctx.db.count(bars, { source: "trades" }),
        importedBars: await ctx.db.count(bars, { source: "provider" }),
        valuations: await ctx.db.count(valuations, {}),
        evidenceSnapshots: await ctx.db.count(observations, {}),
        decisions: await ctx.db.count(decisions, {}),
        proposals: await ctx.db.count(proposals, {}),
        orders: await ctx.db.count(orders, {}),
        fills: await ctx.db.count(fills, {}),
      },
      ...(oldest ? { oldestLiveBar: oldest.start } : {}),
      journal: "FeltDB keeps the newest 100,000 operations of its journal (history.retainOperations); records are never touched by it.",
      policy: [
        "Quotes and trades stream through the application; they are not stored tick by tick.",
        "The latest quote per instrument is live state, overwritten in place.",
        `Live 1-minute bars are kept ${w.liveBarDays} days; imported history is kept with its dataset.`,
        `Equity points: per minute for ${w.valuationMinuteDays} days, hourly for ${w.valuationHourlyDays} days.`,
        "Decisions that acted, risk verdicts, orders, fills, positions, rules, backtests, recommendations, evidence snapshots and the trail are kept.",
        "A decision embeds the bars it acted on, so it stays explainable after those bars are purged.",
      ],
    };
  },
});

export const purge = app.mutation({
  access: "retention.manage",
  args: { budget: s.optional(s.integer({ minimum: 1, maximum: 5000 })) },
  returns: s.object({ liveBars: s.integer(), minuteValuations: s.integer(), hourlyValuations: s.integer(), complete: s.boolean() }),
  capability: { name: "retention.purge", description: "Purge expired rolling data now (at most `budget` records per call; call again while complete is false). Evidence is never purged." },
  handler: async (ctx, { budget }) => {
    const r = await purgeExpired(ctx, Date.now(), budget ?? 2000);
    await record(ctx, "system", "retention", "retention.purged", { ...r, by: actorOf(ctx).id, causation: null });
    return r;
  },
});

export const configure = app.mutation({
  access: "retention.manage",
  args: { windows: Retention, reason: s.string({ minLength: 1, maxLength: 500 }) },
  returns: s.null(),
  capability: { name: "retention.configure", description: "Change how long rolling data (live bars, equity points) is kept. Evidence windows are not configurable: it is kept." },
  handler: async (ctx, { windows, reason }) => {
    const c = await ensureControls(ctx);
    const before = await retentionOf(ctx);
    await ctx.db.patch(controls, c.id, { retention: windows, updatedAt: Date.now() });
    await record(ctx, "system", "retention", "retention.configured", { before, after: windows, reason, by: actorOf(ctx).id, causation: null });
    return null;
  },
});
