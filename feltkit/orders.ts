/**
 * Execution and controls, as people and agents reach them.
 *
 * Three separate operations, never one:
 *   controls.halt       stop new orders (the kill switch); nothing resting is touched
 *   orders.cancelall    cancel resting orders; positions are untouched
 *   positions.flatten   close positions with reduce-only market orders, through the risk engine
 */
import { fail, s } from "@feltdb/feltkit";
import type { Intent } from "../shared/types.js";
import { app, decisions, fills, observations, OPEN_STATUS, orders, positions, proposals, bars, trail } from "./app.js";
import { judge, propose, setOrderStatus } from "./_pipeline.js";
import { actorOf, ensureControls, isPerson, record, requireAccount } from "./_util.js";
import { controls } from "./app.js";

const IntentIn = s.object({
  instrumentId: s.string(),
  side: s.enum(["buy", "sell"]),
  qty: s.number({ minimum: 0 }),
  type: s.enum(["market", "limit", "stop"]),
  limitPrice: s.optional(s.number({ minimum: 0 })),
  stopPrice: s.optional(s.number({ minimum: 0 })),
  reduceOnly: s.optional(s.boolean()),
  ttlMs: s.optional(s.integer({ minimum: 1000, maximum: 7 * 86_400_000 })),
  reason: s.string({ minLength: 1, maxLength: 1000 }),
});

const Check = s.object({ rule: s.string(), passed: s.boolean(), detail: s.string() });
const originOf = (type: string | undefined): "agent" | "person" => (type === "user" ? "person" : "agent");

export const evaluate = app.query({
  access: "trading.read",
  args: { accountId: s.string(), intent: IntentIn },
  returns: s.object({ approved: s.boolean(), qty: s.number(), checks: s.array(Check), reasons: s.array(s.string()) }),
  capability: { name: "risk.evaluate", description: "Dry run: what the risk engine would decide about this proposal now, every check included. Records nothing and authorizes nothing." },
  handler: async (ctx, { accountId, intent }) => {
    await requireAccount(ctx, accountId);
    const now = Date.now();
    const r = await judge(ctx, { accountId, intent: intent as Intent, origin: originOf(ctx.auth.principal?.type), submittedBy: actorOf(ctx), intentKey: `dryrun:${now}`, now });
    return { approved: r.approved, qty: r.qty, checks: r.checks, reasons: r.reasons };
  },
});

export const submit = app.mutation({
  access: "proposals.submit",
  args: { accountId: s.string(), intent: IntentIn, clientKey: s.string({ minLength: 1, maxLength: 120 }) },
  returns: s.object({ proposalId: s.string(), orderId: s.optional(s.string()), approved: s.boolean(), reasons: s.array(s.string()) }),
  capability: { name: "proposals.submit", description: "Propose a trade. The risk engine decides; an approved proposal becomes an order. clientKey makes a retried submission a duplicate, not a second order. Agents may propose for simulation and paper accounts only." },
  handler: async (ctx, { accountId, intent, clientKey }) => {
    const account = await requireAccount(ctx, accountId);
    const origin = originOf(ctx.auth.principal?.type);
    if (origin === "agent" && account.mode === "live") fail("FORBIDDEN", "Agents may not propose trades for live accounts.");
    const who = actorOf(ctx);
    const r = await propose(ctx, { accountId, intent: intent as Intent, origin, submittedBy: who, intentKey: `${who.id}:${clientKey}`, now: Date.now() });
    return { proposalId: r.proposalId, ...(r.orderId ? { orderId: r.orderId } : {}), approved: r.approved, reasons: r.reasons };
  },
});

export const listOrders = app.query({
  access: "trading.read",
  args: { accountId: s.optional(s.string()), openOnly: s.optional(s.boolean()), limit: s.optional(s.integer({ minimum: 1, maximum: 1000 })) },
  returns: s.array(s.doc(orders)),
  capability: { name: "orders.list", description: "Orders, newest first, with their full status history." },
  handler: async (ctx, { accountId, openOnly, limit }) => {
    const where = [...(accountId ? [{ field: "accountId", eq: accountId } as const] : []), ...(openOnly ? [{ field: "status", in: [...OPEN_STATUS] } as const] : [])];
    const rows = (await ctx.db.query(orders, { where, limit: 1000 })).records.sort((a, b) => b.acceptedAt - a.acceptedAt);
    return rows.slice(0, limit ?? 200);
  },
});

export const listFills = app.query({
  access: "trading.read",
  args: { accountId: s.optional(s.string()), limit: s.optional(s.integer({ minimum: 1, maximum: 1000 })) },
  returns: s.array(s.doc(fills)),
  capability: { name: "fills.list", description: "Executions, newest first: simulated (with the observation they filled against) or reported by a venue." },
  handler: async (ctx, { accountId, limit }) =>
    (await ctx.db.query(fills, { ...(accountId ? { where: [{ field: "accountId", eq: accountId }] } : {}), orderBy: [{ field: "time", direction: "desc" }], limit: limit ?? 200 })).records,
});

export const listProposals = app.query({
  access: "trading.read",
  args: { accountId: s.optional(s.string()), rejectedOnly: s.optional(s.boolean()), limit: s.optional(s.integer({ minimum: 1, maximum: 500 })) },
  returns: s.array(s.doc(proposals)),
  capability: { name: "proposals.list", description: "Proposals and the risk engine's verdict on each, newest first; rejected ones carry every failed check." },
  handler: async (ctx, { accountId, rejectedOnly, limit }) => {
    const where = [...(accountId ? [{ field: "accountId", eq: accountId } as const] : []), ...(rejectedOnly ? [{ field: "approved", eq: false } as const] : [])];
    return (await ctx.db.query(proposals, { where, limit: 1000 })).records.sort((a, b) => b.createdAt - a.createdAt).slice(0, limit ?? 100);
  },
});

export const cancel = app.mutation({
  access: "orders.cancel",
  args: { orderId: s.string(), reason: s.string({ minLength: 1, maxLength: 500 }) },
  returns: s.string(),
  capability: { name: "orders.cancel", description: "Cancel one resting order. A simulated order is cancelled at once; a venue order is marked cancel_requested until the venue confirms." },
  handler: async (ctx, { orderId, reason }) => {
    const o = await ctx.db.get(orders, orderId);
    if (!o) fail("NOT_FOUND", "No such order.");
    return cancelOne(ctx, o, reason);
  },
});

async function cancelOne(ctx: Parameters<typeof record>[0], o: NonNullable<Awaited<ReturnType<typeof getO>>>, reason: string) {
  if (!(OPEN_STATUS as readonly string[]).includes(o.status) || o.status === "cancel_requested") return o.status;
  const now = Date.now();
  const who = actorOf(ctx).id;
  if (o.execution === "internal" || o.status === "authorized") {
    // Nothing was sent anywhere (internal venue, or not yet picked up by the gateway): cancel here.
    await setOrderStatus(ctx, o, "cancelled", who, reason, now);
    return "cancelled";
  }
  await setOrderStatus(ctx, o, "cancel_requested", who, reason, now);
  return "cancel_requested";
}
const getO = (ctx: Parameters<typeof record>[0], id: string) => ctx.db.get(orders, id);

export const cancelAll = app.mutation({
  access: "orders.cancel",
  args: { accountId: s.optional(s.string()), reason: s.string({ minLength: 1, maxLength: 500 }) },
  returns: s.object({ cancelled: s.integer(), requested: s.integer() }),
  capability: { name: "orders.cancelall", description: "Cancel every resting order (of one account, or all). Positions are not closed: that is positions.flatten." },
  handler: async (ctx, { accountId, reason }) => {
    const where = [...(accountId ? [{ field: "accountId", eq: accountId } as const] : []), { field: "status", in: [...OPEN_STATUS] } as const];
    const open = (await ctx.db.query(orders, { where, limit: 1000 })).records;
    let cancelled = 0;
    let requested = 0;
    for (const o of open) {
      const r = await cancelOne(ctx, o, reason);
      if (r === "cancelled") cancelled++;
      if (r === "cancel_requested") requested++;
    }
    await record(ctx, "system", "controls", "orders.cancelall", { account: accountId ?? "all", cancelled, requested, reason, by: actorOf(ctx).id, causation: null });
    return { cancelled, requested };
  },
});

export const flatten = app.mutation({
  access: "positions.flatten",
  args: { accountId: s.string(), instrumentKey: s.optional(s.string()), reason: s.string({ minLength: 1, maxLength: 500 }) },
  returns: s.array(s.object({ instrumentKey: s.string(), proposalId: s.string(), approved: s.boolean(), reasons: s.array(s.string()) })),
  capability: { name: "positions.flatten", description: "Close positions with reduce-only market orders. They pass the kill switch (closing is allowed while halted) but every other risk check still applies, including fresh data." },
  handler: async (ctx, { accountId, instrumentKey, reason }) => {
    if (!isPerson(ctx)) fail("FORBIDDEN", "Flattening is an operator action: a person performs it.");
    await requireAccount(ctx, accountId);
    const held = (await ctx.db.find(positions, { accountId })).filter((p) => p.qty !== 0 && (!instrumentKey || p.instrumentKey === instrumentKey));
    const now = Date.now();
    const out = [];
    for (const p of held) {
      const intent: Intent = { instrumentId: p.instrumentKey, side: p.qty > 0 ? "sell" : "buy", qty: Math.abs(p.qty), type: "market", reduceOnly: true, reason: `flatten: ${reason}` };
      const r = await propose(ctx, { accountId, intent, origin: "operator", submittedBy: actorOf(ctx), intentKey: `flatten:${accountId}:${p.instrumentKey}:${now}`, now });
      out.push({ instrumentKey: p.instrumentKey, proposalId: r.proposalId, approved: r.approved, reasons: r.reasons });
    }
    await record(ctx, "system", "controls", "positions.flatten", { account: accountId, positions: out.length, reason, by: actorOf(ctx).id, causation: null });
    return out;
  },
});

export const halt = app.mutation({
  access: "controls.halt",
  args: { reason: s.string({ minLength: 1, maxLength: 500 }) },
  returns: s.null(),
  capability: { name: "controls.halt", description: "The kill switch: stop every new order now, for every account. Resting orders and positions are left as they are (cancel and flatten are separate)." },
  handler: async (ctx, { reason }) => {
    const c = await ensureControls(ctx);
    const now = Date.now();
    await ctx.db.patch(controls, c.id, { tradingHalted: true, haltReason: reason, haltedBy: actorOf(ctx), haltedAt: now, updatedAt: now });
    await record(ctx, "system", "controls", "trading.halted", { reason, by: actorOf(ctx).id, causation: null });
    return null;
  },
});

export const resume = app.mutation({
  access: "controls.resume",
  args: { reason: s.string({ minLength: 1, maxLength: 500 }) },
  returns: s.null(),
  capability: { name: "controls.resume", description: "Lift the kill switch (owners only, people only)." },
  handler: async (ctx, { reason }) => {
    if (!isPerson(ctx)) fail("FORBIDDEN", "Only a person can resume trading.");
    const c = await ensureControls(ctx);
    const now = Date.now();
    await ctx.db.patch(controls, c.id, { tradingHalted: false, haltReason: undefined, haltedBy: undefined, haltedAt: undefined, updatedAt: now });
    await record(ctx, "system", "controls", "trading.resumed", { reason, by: actorOf(ctx).id, causation: null });
    return null;
  },
});

// ---- Reconstruction -----------------------------------------------------------------------------------------

export const explain = app.query({
  access: "trading.read",
  args: { proposalId: s.string() },
  returns: s.object({
    proposal: s.doc(proposals),
    decision: s.nullable(s.doc(decisions)),
    bars: s.array(s.doc(bars)),
    observations: s.array(s.doc(observations)),
    order: s.nullable(s.doc(orders)),
    fills: s.array(s.doc(fills).extend({ observation: s.nullable(s.doc(observations)) })),
    position: s.nullable(s.doc(positions)),
    events: s.array(s.doc(trail)),
    story: s.array(s.string()),
  }),
  capability: { name: "trades.explain", description: "Reconstruct why a trade happened: the observations and bars a strategy saw, its decision and indicators, the risk verdict with every check, the order's lifecycle, each fill and what it filled against, and the resulting position." },
  handler: async (ctx, { proposalId }) => {
    const p = await ctx.db.get(proposals, proposalId);
    if (!p) fail("NOT_FOUND", "No such proposal.");
    const decision = p.decisionId ? await ctx.db.get(decisions, p.decisionId) : null;
    const barDocs = decision ? (await Promise.all(decision.barIds.slice(-10).map((id) => ctx.db.get(bars, id)))).filter((b) => b !== null) : [];
    const obsIds = [...new Set([...(decision?.observationIds.slice(-10) ?? []), ...(p.quoteObservationId ? [p.quoteObservationId] : [])])];
    const obs = (await Promise.all(obsIds.map((id) => ctx.db.get(observations, id)))).filter((o) => o !== null);
    const order = p.orderId ? await ctx.db.get(orders, p.orderId) : null;
    const fillDocs = order ? await ctx.db.find(fills, { orderId: order.id }, { orderBy: [{ field: "time", direction: "asc" }] }) : [];
    const withObs = await Promise.all(fillDocs.map(async (f) => ({ ...f, observation: f.observationId ? ((await ctx.db.get(observations, f.observationId)) ?? null) : null })));
    const [position] = await ctx.db.find(positions, { accountId: p.accountId, instrumentKey: p.instrumentKey }, { limit: 1 });
    const events = (await trail.history(ctx, "chain", proposalId, { limit: 200 })) as never;
    const intent = p.intent as { side: string; qty: number; type: string; reason: string };
    const story = [
      decision ? `A ${decision.signal} decision on the bar starting ${new Date(decision.barStart).toISOString()}: ${decision.reason}.` : `Proposed by ${p.submittedBy.id} (${p.origin}): ${intent.reason}.`,
      `Proposal: ${intent.side} ${intent.qty} ${p.instrumentKey} (${intent.type}).`,
      p.approved ? `The risk engine approved it after ${p.checks.length} checks.` : `The risk engine rejected it: ${p.reasons.join("; ")}.`,
      ...(order ? [`Order ${order.status}: ${order.filledQty} of ${order.qty} filled${order.filledQty ? ` at an average ${order.avgFillPrice}` : ""}, fees ${order.fees.toFixed(4)}.`] : []),
      ...withObs.map((f) => `Fill ${f.side} ${f.qty} @ ${f.price} (${f.source}${f.observation ? `, against the ${f.observation.provider} quote at ${new Date(f.observation.eventTime).toISOString()}` : ""}).`),
      ...(position ? [`Position now ${position.qty} at an average ${position.avgPrice}; realized P&L ${position.realizedPnl.toFixed(2)}.`] : []),
    ];
    return { proposal: p, decision: decision ?? null, bars: barDocs, observations: obs, order: order ?? null, fills: withObs, position: position ?? null, events, story };
  },
});

export const activity = app.query({
  access: "trading.read",
  args: { limit: s.optional(s.integer({ minimum: 1, maximum: 500 })), subject: s.optional(s.enum(["chain", "account", "strategy", "system", "market", "recommendation"])), type: s.optional(s.string()) },
  returns: s.array(s.doc(trail)),
  capability: { name: "activity.list", description: "The evidence trail, newest first: decisions, risk verdicts, orders, fills, position changes, configuration changes, health, recommendations, user actions." },
  handler: async (ctx, { limit, subject, type }) => {
    const rows = await ctx.db.find(trail, { ...(subject ? { subjectType: subject } : {}), ...(type ? { type } : {}) }, { orderBy: [{ field: "at", direction: "desc" }], limit: limit ?? 200 });
    return rows;
  },
});
