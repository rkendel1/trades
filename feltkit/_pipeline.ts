/**
 * The trading pipeline, composed of separate capabilities:
 *
 *   observation → strategy step (shared/runtime) → proposal → risk (shared/risk) → order → fill → position
 *
 * Every arrow writes evidence to the trail under the proposal's chain. Strategies never import orders; the risk
 * engine never sees who would like it to approve; execution only receives approved orders.
 */
import type { MutationCtx, QueryCtx } from "@feltdb/feltkit";
import { applyFill as ledgerApply, cashDelta, emptyPosition, unrealized } from "../shared/ledger.js";
import { evaluateRisk, type RiskCheck } from "../shared/risk.js";
import { intentKey as makeIntentKey, step } from "../shared/runtime.js";
import { DEFAULT_ASSUMPTIONS, trySimFill, type Touch } from "../shared/simvenue.js";
import { STRATEGIES } from "../shared/strategies.js";
import type { Bar, Fill, Intent } from "../shared/types.js";
import { mid, roundTo } from "../shared/types.js";
import { accounts, assignments, bars, decisions, fills, observations, OPEN_STATUS, orders, positions, proposals, quotes, revisions, valuations } from "./app.js";
import { bump, ensureControls, getInstrument, limitsFor, readControls, record, toInstrument, utcDay } from "./_util.js";

const EPS = 1e-12;
const HISTORY = 50;

const pushHistory = <T>(list: T[], entry: T) => [...list, entry].slice(-HISTORY);

/**
 * Write an evidence snapshot of the current quote of an instrument, because something is acting on it. The same
 * quote (instrument and venue time) is captured once and shared by everything that cites it.
 */
export async function captureQuote(ctx: MutationCtx, instrumentKey: string, reason: "decision" | "risk" | "fill" | "capture", now: number): Promise<string | undefined> {
  const [q] = await ctx.db.find(quotes, { instrumentKey }, { limit: 1 });
  if (!q) return undefined;
  const [same] = await ctx.db.find(observations, { instrumentKey, eventTime: q.eventTime, kind: "quote" }, { limit: 1 });
  if (same) return same.id;
  return ctx.db.insert(observations, {
    kind: "quote",
    provider: q.provider,
    instrumentKey,
    stream: q.stream,
    ...(q.sequence !== undefined ? { sequence: q.sequence } : {}),
    eventTime: q.eventTime,
    receivedAt: q.receivedAt,
    capturedAt: now,
    data: { bid: q.bid, ask: q.ask, ...(q.bidSize !== undefined ? { bidSize: q.bidSize } : {}), ...(q.askSize !== undefined ? { askSize: q.askSize } : {}), ...(q.last !== undefined ? { last: q.last } : {}) },
    raw: q.raw,
    latencyMs: q.receivedAt - q.eventTime,
    reason,
  });
}

// ---- Proposals and risk -------------------------------------------------------------------------------------

export interface ProposeInput {
  accountId: string;
  intent: Intent;
  origin: "strategy" | "agent" | "person" | "operator";
  submittedBy: { id: string; type: string };
  intentKey: string;
  now: number;
  assignmentId?: string;
  decisionId?: string;
}

export interface ProposeResult {
  proposalId: string;
  orderId?: string;
  approved: boolean;
  reasons: string[];
}

/**
 * The risk judgement of an intent, read-only: every check, from stored state only. `propose` records it; the
 * `risk.evaluate` query shows it without recording anything.
 */
export async function judge(ctx: QueryCtx | MutationCtx, input: Omit<ProposeInput, "assignmentId" | "decisionId">) {
  const { intent, now } = input;
  const account = await ctx.db.get(accounts, input.accountId);
  if (!account) throw new Error(`no account ${input.accountId}`);
  const ins = await getInstrument(ctx, intent.instrumentId);
  const extra: RiskCheck[] = [];
  const add = (rule: string, passed: boolean, detail: string) => extra.push({ rule, passed, detail });

  // Mode and authorization: decided from stored state, never from the proposal.
  if (account.mode === "live") {
    const auth = account.liveAuthorization;
    const valid = !!auth && auth.until > now;
    add("live_authorization", valid, valid ? `live trading authorized by ${auth!.by} until ${new Date(auth!.until).toISOString()}` : "this live account has no current live authorization");
    add("live_origin", input.origin !== "agent", input.origin === "agent" ? "an agent may not propose orders for a live account" : `origin ${input.origin}`);
    add("live_execution", account.execution !== "internal", account.execution === "internal" ? "a live account must execute on a venue" : `executes on ${account.execution}`);
  } else {
    add("account_mode", true, `${account.mode}: no real-money exposure`);
  }
  add("instrument_known", !!ins, ins ? `${ins.symbol} on ${ins.venue}` : `no instrument ${intent.instrumentId}`);

  let checks: RiskCheck[] = extra;
  let qty = intent.qty;
  let breach: string[] = [];
  let hasQuote = false;
  if (ins) {
    const [q] = await ctx.db.find(quotes, { instrumentKey: ins.key }, { limit: 1 });
    hasQuote = !!q;
    const held = await ctx.db.find(positions, { accountId: account.id });
    const open = (await ctx.db.query(orders, { where: [{ field: "accountId", eq: account.id }, { field: "status", in: [...OPEN_STATUS] }], limit: 1000 })).records;
    const limits = await limitsFor(ctx, account.id);
    const sameIntent = await ctx.db.find(proposals, { intentKey: input.intentKey, approved: true }, { limit: 5 });
    const recent = (await ctx.db.query(orders, { where: [{ field: "accountId", eq: account.id }, { field: "acceptedAt", gt: now - 60_000 }], limit: 1000 })).records;
    const controls = await readControls(ctx);
    const risk = evaluateRisk(
      { accountId: account.id, instrumentId: ins.key, venue: ins.venue, side: intent.side, qty: intent.qty, type: intent.type, limitPrice: intent.limitPrice, stopPrice: intent.stopPrice, reduceOnly: intent.reduceOnly, intentKey: input.intentKey, origin: input.origin },
      {
        now,
        instrument: toInstrument(ins),
        quote: q ? { bid: q.bid, ask: q.ask, eventTime: q.eventTime, receivedAt: q.receivedAt } : null,
        account: { mode: account.mode, cash: account.cash, equity: account.equity, peakEquity: account.peakEquity, dayStartEquity: account.dayStartEquity, venue: account.venue },
        positions: held.map((p) => ({ instrumentId: p.instrumentKey, venue: p.venue, qty: p.qty, mark: p.mark || p.avgPrice })),
        openOrders: open.map((o) => ({ instrumentId: o.instrumentKey, venue: o.venue, side: o.side, remaining: o.qty - o.filledQty, price: o.limitPrice ?? (q ? mid(q) : o.avgFillPrice) })),
        recentIntentKeys: sameIntent.filter((p) => p.createdAt > now - limits.duplicateWindowMs).map((p) => p.intentKey),
        ordersLastMinute: recent.length,
        controls: { tradingHalted: controls?.tradingHalted ?? false, haltReason: controls?.haltReason, breakers: account.breakers.map((b) => ({ name: b.name, tripped: b.tripped, reason: b.reason })) },
        limits,
      },
    );
    checks = [...extra, ...risk.checks];
    qty = risk.qty;
    breach = risk.breach;
  }
  return { account, ins, checks, qty, breach, hasQuote, approved: checks.every((c) => c.passed), reasons: checks.filter((c) => !c.passed).map((c) => c.detail) };
}

export async function propose(ctx: MutationCtx, input: ProposeInput): Promise<ProposeResult> {
  const { intent, now } = input;
  await ensureControls(ctx);
  const { account, ins, checks, qty, breach, hasQuote } = await judge(ctx, input);
  // The quote the verdict rested on becomes evidence (shared with the decision's snapshot when it is the same quote).
  const quoteObservationId = ins && hasQuote ? await captureQuote(ctx, ins.key, "risk", now) : undefined;
  const approved = checks.every((c) => c.passed);
  const reasons = checks.filter((c) => !c.passed).map((c) => c.detail);
  const proposalId = await ctx.db.insert(proposals, {
    accountId: account.id,
    ...(input.assignmentId ? { assignmentId: input.assignmentId } : {}),
    ...(input.decisionId ? { decisionId: input.decisionId } : {}),
    origin: input.origin,
    submittedBy: input.submittedBy,
    instrumentKey: intent.instrumentId,
    intent: { ...intent },
    intentKey: input.intentKey,
    approved,
    checks,
    reasons,
    ...(quoteObservationId ? { quoteObservationId } : {}),
    createdAt: now,
  });
  const rel = { account: account.id, instrument: intent.instrumentId, venue: ins?.venue, strategy: input.assignmentId, correlation: proposalId };
  await record(ctx, "chain", proposalId, "proposal.created", { ...rel, causation: input.decisionId ?? null, origin: input.origin, intent, intentKey: input.intentKey, quoteObservationId });
  await record(ctx, "chain", proposalId, approved ? "risk.approved" : "risk.rejected", { ...rel, causation: proposalId, reasons, failed: checks.filter((c) => !c.passed).map((c) => c.rule), checks: checks.length });
  await bump(ctx, approved ? "proposals.approved" : "proposals.rejected", 1, now);

  if (breach.length) await tripBreakers(ctx, account.id, breach, now, "risk evaluation found the limit breached");
  if (!approved || !ins) return { proposalId, approved, reasons };

  const internal = account.execution === "internal";
  const orderId = await ctx.db.insert(orders, {
    accountId: account.id,
    proposalId,
    instrumentKey: ins.key,
    venue: ins.venue,
    execution: account.execution,
    mode: account.mode,
    side: intent.side,
    type: intent.type,
    qty,
    ...(intent.limitPrice !== undefined ? { limitPrice: intent.limitPrice } : {}),
    ...(intent.stopPrice !== undefined ? { stopPrice: intent.stopPrice } : {}),
    reduceOnly: intent.reduceOnly === true,
    filledQty: 0,
    avgFillPrice: 0,
    fees: 0,
    status: internal ? "open" : "authorized",
    clientOrderId: `te-${proposalId}`,
    acceptedAt: now,
    ...(intent.ttlMs ? { expiresAt: now + intent.ttlMs } : {}),
    history: [{ status: internal ? "open" : "authorized", at: now, source: "risk", detail: internal ? "accepted by the simulated venue" : `authorized; waiting for the gateway to submit to ${account.execution}` }],
    updatedAt: now,
  });
  await ctx.db.patch(proposals, proposalId, { orderId });
  await record(ctx, "chain", proposalId, "order.authorized", { ...rel, causation: proposalId, order: orderId, qty, side: intent.side, type: intent.type, execution: account.execution, mode: account.mode });
  await bump(ctx, "orders", 1, now);
  return { proposalId, orderId, approved, reasons };
}

// ---- Fills and positions ------------------------------------------------------------------------------------

type OrderDoc = NonNullable<Awaited<ReturnType<typeof getOrder>>>;
const getOrder = (ctx: MutationCtx, id: string) => ctx.db.get(orders, id);

/**
 * Apply one fill, from the simulated venue or a venue report. A fill key seen before is ignored (returns false):
 * the same execution reported twice changes nothing.
 */
export async function applyFill(ctx: MutationCtx, order: OrderDoc, fill: Fill, meta: { source: "simulated" | "venue"; fillKey: string; observationId?: string; raw?: string; now: number }): Promise<boolean> {
  const [dup] = await ctx.db.find(fills, { fillKey: meta.fillKey }, { limit: 1 });
  if (dup) return false;
  // Quantities live on the venue's size grid; floating-point residue never becomes a position or a dust fill.
  const inc = (await getInstrument(ctx, order.instrumentKey))?.sizeIncrement ?? 1e-12;
  const remaining = roundTo(order.qty - order.filledQty, inc);
  const qty = roundTo(Math.min(fill.qty, remaining), inc);
  if (qty <= EPS) return false;
  const f = { ...fill, qty };
  await ctx.db.insert(fills, {
    orderId: order.id,
    accountId: order.accountId,
    instrumentKey: order.instrumentKey,
    side: f.side,
    qty: f.qty,
    price: f.price,
    fee: f.fee,
    liquidity: f.liquidity,
    time: f.time,
    source: meta.source,
    fillKey: meta.fillKey,
    ...(meta.observationId ? { observationId: meta.observationId } : {}),
    ...(meta.raw ? { raw: meta.raw.slice(0, 4000) } : {}),
  });

  const filledQty = roundTo(order.filledQty + qty, inc);
  const avgFillPrice = (order.avgFillPrice * order.filledQty + f.price * qty) / filledQty;
  const done = filledQty >= order.qty - EPS;
  const status = done ? "filled" : order.status === "cancel_requested" ? "cancel_requested" : "partially_filled";
  await ctx.db.patch(orders, order.id, {
    filledQty,
    avgFillPrice,
    fees: order.fees + f.fee,
    status,
    history: pushHistory(order.history, { status, at: meta.now, source: meta.source, detail: `${f.side} ${qty} @ ${f.price} (fee ${f.fee.toFixed(4)})` }),
    updatedAt: meta.now,
  });

  const [pos] = await ctx.db.find(positions, { accountId: order.accountId, instrumentKey: order.instrumentKey }, { limit: 1 });
  const before = pos ? { instrumentId: pos.instrumentKey, qty: pos.qty, avgPrice: pos.avgPrice, realizedPnl: pos.realizedPnl, fees: pos.fees } : emptyPosition(order.instrumentKey);
  const applied = ledgerApply(before, f);
  const position = { ...applied.position, qty: roundTo(applied.position.qty, inc) };
  if (position.qty === 0) position.avgPrice = 0;
  const realized = applied.realized;
  if (pos) await ctx.db.patch(positions, pos.id, { qty: position.qty, avgPrice: position.avgPrice, realizedPnl: position.realizedPnl, fees: position.fees, mark: pos.mark || f.price, updatedAt: meta.now });
  else await ctx.db.insert(positions, { accountId: order.accountId, instrumentKey: order.instrumentKey, venue: order.venue, qty: position.qty, avgPrice: position.avgPrice, realizedPnl: position.realizedPnl, fees: position.fees, mark: f.price, markTime: f.time, updatedAt: meta.now });

  const account = (await ctx.db.get(accounts, order.accountId))!;
  await ctx.db.patch(accounts, account.id, { cash: account.cash + cashDelta(f), updatedAt: meta.now });

  const rel = { account: order.accountId, instrument: order.instrumentKey, venue: order.venue, correlation: order.proposalId, order: order.id };
  await record(ctx, "chain", order.proposalId, done ? "order.filled" : "order.partially_filled", { ...rel, causation: meta.observationId ?? meta.fillKey, source: meta.source, qty, price: f.price, fee: f.fee, filledQty, of: order.qty });
  await record(ctx, "chain", order.proposalId, "position.changed", { ...rel, causation: meta.fillKey, from: before.qty, to: position.qty, avgPrice: position.avgPrice, realized });
  await bump(ctx, "fills", 1, meta.now);
  return true;
}

export async function setOrderStatus(ctx: MutationCtx, order: OrderDoc, status: OrderDoc["status"], source: string, detail: string, now: number, extra: Record<string, unknown> = {}) {
  await ctx.db.patch(orders, order.id, { status, history: pushHistory(order.history, { status, at: now, source, detail }), updatedAt: now, ...extra });
  await record(ctx, "chain", order.proposalId, `order.${status}`, { account: order.accountId, instrument: order.instrumentKey, venue: order.venue, correlation: order.proposalId, order: order.id, causation: order.id, source, detail });
}

/**
 * The simulated venue: try every resting internal order on this instrument against the quote just ingested
 * (already the instrument's latest quote). A fill captures that quote as evidence; a quote that fills nothing is
 * not stored.
 */
export async function simulate(ctx: MutationCtx, instrumentKey: string, touch: Touch, now: number) {
  const resting = (await ctx.db.query(orders, { where: [{ field: "instrumentKey", eq: instrumentKey }, { field: "status", in: ["open", "partially_filled", "cancel_requested"] }], limit: 1000 })).records.filter((o) => o.execution === "internal");
  if (!resting.length) return 0;
  const ins = await getInstrument(ctx, instrumentKey);
  let filled = 0;
  let evidence: string | undefined;
  for (const o of resting) {
    if (o.status === "cancel_requested") {
      await setOrderStatus(ctx, o, "cancelled", "simulated venue", "cancelled at the venue before the next fill", now);
      continue;
    }
    if (o.expiresAt !== undefined && touch.time >= o.expiresAt) {
      await setOrderStatus(ctx, o, "expired", "simulated venue", "time-to-live elapsed", now);
      continue;
    }
    const r = trySimFill({ instrumentId: o.instrumentKey, side: o.side, type: o.type, qty: o.qty, filledQty: o.filledQty, limitPrice: o.limitPrice, stopPrice: o.stopPrice, acceptedAt: o.acceptedAt }, touch, DEFAULT_ASSUMPTIONS, ins?.sizeIncrement ?? 1e-8);
    if (!r.fill) continue;
    evidence ??= await captureQuote(ctx, instrumentKey, "fill", now);
    if (await applyFill(ctx, o, r.fill, { source: "simulated", fillKey: `sim:${instrumentKey}:${touch.time}:${o.id}`, observationId: evidence, now })) filled++;
  }
  return filled;
}

// ---- Valuation and circuit breakers -------------------------------------------------------------------------

export async function tripBreakers(ctx: MutationCtx, accountId: string, names: string[], now: number, why: string) {
  const account = (await ctx.db.get(accounts, accountId))!;
  let changed = false;
  const list = [...account.breakers];
  for (const name of names) {
    const i = list.findIndex((b) => b.name === name);
    if (i >= 0 && list[i].tripped) continue;
    const entry = { name, tripped: true, reason: why, at: now };
    if (i >= 0) list[i] = entry;
    else list.push(entry);
    changed = true;
    await record(ctx, "account", accountId, "breaker.tripped", { account: accountId, breaker: name, reason: why, causation: null });
  }
  if (changed) await ctx.db.patch(accounts, accountId, { breakers: list, updatedAt: now });
}

/** Mark every position of these accounts at the latest mid, roll the day, check loss limits, snapshot equity. */
export async function revalue(ctx: MutationCtx, accountIds: string[], now: number, snapshot: boolean) {
  for (const id of new Set(accountIds)) {
    const account = (await ctx.db.get(accounts, id))!;
    const held = await ctx.db.find(positions, { accountId: id });
    let marked = 0;
    let gross = 0;
    let upnl = 0;
    let rpnl = 0;
    for (const p of held) {
      const [q] = await ctx.db.find(quotes, { instrumentKey: p.instrumentKey }, { limit: 1 });
      const mark = q ? mid(q) : p.mark;
      if (q && (mark !== p.mark || q.eventTime !== p.markTime)) await ctx.db.patch(positions, p.id, { mark, markTime: q.eventTime });
      marked += p.qty * mark;
      gross += Math.abs(p.qty) * mark;
      upnl += unrealized({ instrumentId: p.instrumentKey, qty: p.qty, avgPrice: p.avgPrice, realizedPnl: p.realizedPnl, fees: p.fees }, mark);
      rpnl += p.realizedPnl;
    }
    const equity = account.cash + marked;
    const day = utcDay(now);
    const patch: Record<string, unknown> = {};
    let breakers = account.breakers;
    if (day !== account.day) {
      patch.day = day;
      patch.dayStartEquity = equity;
      // The daily-loss breaker belongs to the day it tripped on.
      if (breakers.some((b) => b.name === "daily_loss" && b.tripped)) {
        breakers = breakers.map((b) => (b.name === "daily_loss" ? { name: b.name, tripped: false } : b));
        patch.breakers = breakers;
        await record(ctx, "account", id, "breaker.reset", { account: id, breaker: "daily_loss", reason: "a new UTC day started", causation: null });
      }
    }
    const peak = Math.max(account.peakEquity, equity);
    if (equity !== account.equity) patch.equity = equity;
    if (peak !== account.peakEquity) patch.peakEquity = peak;
    if (Object.keys(patch).length) await ctx.db.patch(accounts, id, { ...patch, updatedAt: now });

    const limits = await limitsFor(ctx, id);
    const dayStart = (patch.dayStartEquity as number | undefined) ?? account.dayStartEquity;
    const breach: string[] = [];
    if (equity - dayStart <= -limits.maxDailyLoss) breach.push("daily_loss");
    if (peak > 0 && 1 - equity / peak >= limits.maxDrawdown) breach.push("drawdown");
    if (breach.length) await tripBreakers(ctx, id, breach, now, `equity ${equity.toFixed(2)}: day start ${dayStart.toFixed(2)}, peak ${peak.toFixed(2)}`);

    if (snapshot && (held.length || account.equity !== account.startingCash)) {
      const t = Math.floor(now / 60_000) * 60_000;
      const [exists] = await ctx.db.find(valuations, { accountId: id, t }, { limit: 1 });
      if (!exists) await ctx.db.insert(valuations, { accountId: id, t, equity, cash: account.cash, exposure: gross, unrealizedPnl: upnl, realizedPnl: rpnl });
    }
  }
}

// ---- Strategy evaluation on a closed bar --------------------------------------------------------------------

const toBar = (b: { instrumentKey: string; interval: number; start: number; open: number; high: number; low: number; close: number; volume: number; trades: number }): Bar => ({ instrumentId: b.instrumentKey, interval: b.interval, start: b.start, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume, trades: b.trades });

/** Closed bars, oldest first, for an instrument (bounded). */
export async function closedBars(ctx: MutationCtx, instrumentKey: string, interval: number, limit: number, before?: number) {
  const page = await ctx.db.query(bars, {
    where: [{ field: "instrumentKey", eq: instrumentKey }, { field: "interval", eq: interval }, ...(before !== undefined ? [{ field: "start", lte: before } as const] : [])],
    orderBy: [{ field: "start", direction: "desc" }],
    limit: Math.min(1000, limit + 2),
  });
  return page.records.filter((b) => b.closed).slice(0, limit).reverse();
}

/** Run every active assignment whose primary instrument just closed this bar. Returns the decisions made. */
export async function evaluateBar(ctx: MutationCtx, bar: { id: string; instrumentKey: string; interval: number; start: number }, now: number) {
  const active = await ctx.db.find(assignments, { status: "active" });
  const due = active.filter((a) => a.instruments[0] === bar.instrumentKey && a.interval === bar.interval && a.lastBarStart < bar.start);
  const made: string[] = [];
  for (const a of due) {
    const rev = (await ctx.db.get(revisions, a.revisionId))!;
    const def = STRATEGIES[rev.kind];
    const account = (await ctx.db.get(accounts, a.accountId))!;
    if (!def) {
      await record(ctx, "strategy", a.strategyId, "assignment.error", { assignment: a.id, reason: `unknown strategy kind ${rev.kind}`, causation: bar.id });
      continue;
    }
    const window = def.warmup(rev.params) + 5;
    const series: Record<string, Bar[]> = {};
    for (const key of a.instruments) series[key] = (await closedBars(ctx, key, a.interval, window, bar.start)).map(toBar);
    // The working position: filled quantity plus what resting orders would add. A strategy that sees only fills
    // would enter twice when two bars close before its entry fills.
    const held = await ctx.db.find(positions, { accountId: account.id });
    const resting = (await ctx.db.query(orders, { where: [{ field: "accountId", eq: account.id }, { field: "status", in: [...OPEN_STATUS] }], limit: 1000 })).records;
    const posMap = Object.fromEntries(a.instruments.map((k) => [k, (held.find((p) => p.instrumentKey === k)?.qty ?? 0) + resting.filter((o) => o.instrumentKey === k).reduce((s, o) => s + (o.side === "buy" ? 1 : -1) * (o.qty - o.filledQty), 0)]));
    const decidedAt = bar.start + bar.interval;
    const out = step(def, { now: decidedAt, instruments: a.instruments, bars: series, positions: posMap, equity: account.equity, params: rev.params, state: a.state });
    const indicators = Object.fromEntries(Object.entries(out.indicators).filter(([, v]) => Number.isFinite(v)));
    if (!out.intents.length) {
      // A hold is not an action: it updates the assignment's live state and counters, not the evidence.
      await ctx.db.patch(assignments, a.id, { lastBarStart: bar.start, holds: a.holds + 1, lastEvaluation: { at: now, barStart: bar.start, signal: out.signal, reason: out.reason.slice(0, 500), indicators }, updatedAt: now, ...(out.state ? { state: out.state } : {}) });
      await bump(ctx, "evaluations.hold", 1, now);
      continue;
    }
    // An acting decision embeds what it acted on: the bars it saw (compact) and the quote at that moment.
    const inputs = Object.fromEntries(Object.entries(series).map(([k, list]) => [k, list.slice(-250).map((b) => [b.start, b.open, b.high, b.low, b.close, b.volume])]));
    const quoteId = await captureQuote(ctx, bar.instrumentKey, "decision", now);
    const decisionId = await ctx.db.insert(decisions, {
      assignmentId: a.id,
      revisionId: rev.id,
      accountId: account.id,
      barStart: bar.start,
      at: now,
      signal: out.signal,
      reason: out.reason.slice(0, 1000),
      indicators,
      intents: out.intents.map((i) => ({ ...i })),
      inputs,
      observationIds: quoteId ? [quoteId] : [],
      proposalIds: [],
    });
    await bump(ctx, "decisions", 1, now);
    const proposalIds: string[] = [];
    for (const intent of out.intents) {
      const r = await propose(ctx, { accountId: account.id, intent, origin: "strategy", submittedBy: { id: `assignment:${a.id}`, type: "strategy" }, intentKey: makeIntentKey(a.id, def, bar.start, intent), now, assignmentId: a.id, decisionId });
      proposalIds.push(r.proposalId);
    }
    await ctx.db.patch(decisions, decisionId, { proposalIds });
    await ctx.db.patch(assignments, a.id, { lastBarStart: bar.start, decisions: a.decisions + 1, lastEvaluation: { at: now, barStart: bar.start, signal: out.signal, reason: out.reason.slice(0, 500), indicators }, updatedAt: now, ...(out.state ? { state: out.state } : {}) });
    await record(ctx, "strategy", a.strategyId, "decision", { assignment: a.id, account: account.id, instrument: bar.instrumentKey, strategy: `${def.kind}@${def.version}`, signal: out.signal, reason: out.reason, decision: decisionId, proposals: proposalIds, causation: quoteId ?? bar.id });
    made.push(decisionId);
  }
  return made;
}
