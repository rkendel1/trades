/**
 * Intelligence as an advisory capability. An agent (or a person) records a recommendation: an opportunity, a
 * strategy proposal, a parameter change, a deteriorating strategy, a comparison. It is a hypothesis, labelled as
 * such, and it must cite the evidence it rests on. It changes nothing: applying it is a separate, permissioned act
 * by a person (strategies.revise, assignments.*), and any trade still passes the risk engine.
 */
import { fail, s } from "@feltdb/feltkit";
import { app, backtests, bars, decisions, observations, recommendations, usage } from "./app.js";
import { actorOf, bump, dayKey, record } from "./_util.js";

export const recordRecommendation = app.mutation({
  access: "recommendations.write",
  args: {
    kind: s.enum(["opportunity", "strategy_proposal", "parameter_change", "deterioration", "comparison", "note"]),
    summary: s.string({ minLength: 1, maxLength: 300 }),
    rationale: s.string({ maxLength: 8000 }),
    cites: s.object({ observations: s.optional(s.array(s.string(), { maxItems: 100 })), bars: s.optional(s.array(s.string(), { maxItems: 100 })), backtests: s.optional(s.array(s.string(), { maxItems: 20 })), decisions: s.optional(s.array(s.string(), { maxItems: 50 })) }),
    proposal: s.optional(s.record(s.unknown())),
    model: s.optional(s.string({ maxLength: 120 })),
  },
  returns: s.string(),
  capability: { name: "recommendations.record", description: "Record a hypothesis with the observations, bars, backtests or decisions it rests on (at least one, each must exist). It is advice: it changes no strategy, limit or order." },
  handler: async (ctx, a) => {
    const cites = { observations: a.cites.observations ?? [], bars: a.cites.bars ?? [], backtests: a.cites.backtests ?? [], decisions: a.cites.decisions ?? [] };
    if (!cites.observations.length && !cites.bars.length && !cites.backtests.length && !cites.decisions.length) fail("INVALID_ARGUMENT", "A recommendation must cite the evidence it rests on.");
    for (const id of cites.observations) if (!(await ctx.db.get(observations, id))) fail("INVALID_ARGUMENT", `Cited observation ${id} does not exist.`);
    for (const id of cites.bars) if (!(await ctx.db.get(bars, id))) fail("INVALID_ARGUMENT", `Cited bar ${id} does not exist.`);
    for (const id of cites.backtests) if (!(await ctx.db.get(backtests, id))) fail("INVALID_ARGUMENT", `Cited backtest ${id} does not exist.`);
    for (const id of cites.decisions) if (!(await ctx.db.get(decisions, id))) fail("INVALID_ARGUMENT", `Cited decision ${id} does not exist.`);
    const id = await ctx.db.insert(recommendations, { kind: a.kind, summary: a.summary, rationale: a.rationale, cites, ...(a.proposal ? { proposal: a.proposal } : {}), status: "open", author: actorOf(ctx), ...(a.model ? { model: a.model } : {}), createdAt: Date.now() });
    await record(ctx, "recommendation", id, "recommendation.recorded", { kind: a.kind, author: actorOf(ctx).id, model: a.model ?? null, cites, causation: null });
    await bump(ctx, `recommendations.${actorOf(ctx).type}`);
    return id;
  },
});

export const list = app.query({
  access: "trading.read",
  args: { status: s.optional(s.enum(["open", "accepted", "dismissed"])) },
  returns: s.array(s.doc(recommendations)),
  capability: { name: "recommendations.list", description: "Recommendations (model-generated or human), newest first, with their citations and review." },
  handler: (ctx, { status }) => ctx.db.find(recommendations, status ? { status } : {}, { orderBy: [{ field: "createdAt", direction: "desc" }], limit: 200 }),
});

export const review = app.mutation({
  access: "recommendations.review",
  args: { id: s.string(), status: s.enum(["accepted", "dismissed"]), note: s.optional(s.string({ maxLength: 2000 })) },
  returns: s.null(),
  capability: { name: "recommendations.review", description: "A person accepts or dismisses a recommendation. Accepting records the judgement; applying a change is a separate act." },
  handler: async (ctx, { id, status, note }) => {
    if (ctx.auth.principal?.type !== "user") fail("FORBIDDEN", "A person reviews recommendations.");
    const r = await ctx.db.get(recommendations, id);
    if (!r) fail("NOT_FOUND", "No such recommendation.");
    await ctx.db.patch(recommendations, id, { status, reviewedBy: actorOf(ctx), ...(note ? { reviewNote: note } : {}) });
    await record(ctx, "recommendation", id, `recommendation.${status}`, { by: actorOf(ctx).id, note: note ?? "", causation: id });
    return null;
  },
});

export const usageSummary = app.query({
  access: "trading.read",
  args: { days: s.optional(s.integer({ minimum: 1, maximum: 90 })) },
  returns: s.array(s.object({ day: s.string(), metrics: s.record(s.number()) })),
  capability: { name: "usage.summary", description: "Usage per UTC day: observations, decisions, proposals, orders, fills, backtests, recommendations. The basis for any packaging decision." },
  handler: async (ctx, { days }) => {
    const n = days ?? 14;
    const out = [];
    for (let i = 0; i < n; i++) {
      const day = dayKey(Date.now() - i * 86_400_000);
      const rows = await ctx.db.find(usage, { day });
      if (rows.length) out.push({ day, metrics: Object.fromEntries(rows.map((r) => [r.metric, r.count])) });
    }
    return out;
  },
});
