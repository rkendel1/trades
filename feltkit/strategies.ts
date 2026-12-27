/**
 * Strategy development: the catalog of strategy kinds, named strategies with immutable revisions, and
 * assignments that run a revision against an account. Changing a strategy makes a new revision; running
 * assignments keep the revision they were started with until a person moves them.
 */
import { fail, s } from "@feltdb/feltkit";
import { resolveParams } from "../shared/strategy.js";
import { STRATEGIES } from "../shared/strategies.js";
import { accounts, app, assignments, decisions, revisions, strategies } from "./app.js";
import { actorOf, record, requireInstrument } from "./_util.js";

const LIVE_INTERVAL = 60_000;

const Kind = s.object({
  kind: s.string(),
  name: s.string(),
  description: s.string(),
  version: s.string(),
  instruments: s.object({ min: s.integer(), max: s.integer(), describe: s.string() }),
  params: s.array(s.object({ name: s.string(), type: s.string(), default: s.unknown(), min: s.optional(s.number()), max: s.optional(s.number()), description: s.string() })),
  requiredData: s.array(s.string()),
  entry: s.string(),
  exit: s.string(),
  sizing: s.string(),
  risk: s.string(),
  limitations: s.array(s.string()),
});

export const catalog = app.query({
  access: "trading.read",
  returns: s.array(Kind),
  capability: { name: "strategies.catalog", description: "Every strategy kind: what it does, its parameters with bounds, entry and exit logic, sizing, risk needs and known limitations." },
  handler: () =>
    Object.values(STRATEGIES).map((d) => ({ kind: d.kind, name: d.name, description: d.description, version: d.version, instruments: d.instruments, params: d.params.map((p) => ({ ...p })), requiredData: d.requiredData, entry: d.entry, exit: d.exit, sizing: d.sizing, risk: d.risk, limitations: d.limitations })),
});

function validate(kind: string, params: Record<string, unknown>, instrumentKeys: string[]) {
  const def = STRATEGIES[kind];
  if (!def) fail("INVALID_ARGUMENT", `Unknown strategy kind "${kind}". See strategies.catalog.`);
  if (instrumentKeys.length < def.instruments.min || instrumentKeys.length > def.instruments.max) fail("INVALID_ARGUMENT", `${def.name} takes ${def.instruments.describe}.`);
  try {
    return { def, params: resolveParams(def, params) };
  } catch (e) {
    fail("INVALID_ARGUMENT", (e as Error).message);
  }
}

export const list = app.query({
  access: "trading.read",
  returns: s.array(s.doc(strategies).extend({ revisions: s.array(s.doc(revisions)), assignments: s.array(s.doc(assignments)) })),
  capability: { name: "strategies.list", description: "Strategies with every revision and every assignment." },
  handler: async (ctx) => {
    const all = await ctx.db.find(strategies, {}, { orderBy: [{ field: "createdAt", direction: "desc" }] });
    return Promise.all(
      all.map(async (st) => ({
        ...st,
        revisions: await ctx.db.find(revisions, { strategyId: st.id }, { orderBy: [{ field: "revision", direction: "asc" }] }),
        assignments: await ctx.db.find(assignments, { strategyId: st.id }),
      })),
    );
  },
});

export const create = app.mutation({
  access: "strategies.write",
  args: { name: s.string({ minLength: 1, maxLength: 120 }), kind: s.string(), description: s.optional(s.string({ maxLength: 2000 })), params: s.optional(s.record(s.unknown())), instruments: s.array(s.string(), { minItems: 1, maxItems: 20 }), note: s.optional(s.string({ maxLength: 2000 })) },
  returns: s.object({ strategyId: s.string(), revisionId: s.string() }),
  capability: { name: "strategies.create", description: "Create a strategy from a catalog kind, parameters and instruments. Its first revision is immutable." },
  handler: async (ctx, a) => {
    const { def, params } = validate(a.kind, a.params ?? {}, a.instruments);
    for (const k of a.instruments) await requireInstrument(ctx, k);
    if ((await ctx.db.find(strategies, { name: a.name.trim() }, { limit: 1 })).length) fail("FAILED_PRECONDITION", `A strategy named "${a.name.trim()}" exists.`);
    const now = Date.now();
    const who = actorOf(ctx);
    const strategyId = await ctx.db.insert(strategies, { name: a.name.trim(), kind: def.kind, description: a.description ?? def.description, currentRevision: 1, createdBy: who, createdAt: now, updatedAt: now });
    const revisionId = await ctx.db.insert(revisions, { strategyId, revision: 1, kind: def.kind, kindVersion: def.version, params, instruments: a.instruments, interval: LIVE_INTERVAL, note: a.note ?? "created", createdBy: who, createdAt: now });
    await record(ctx, "strategy", strategyId, "strategy.created", { strategy: strategyId, revision: revisionId, kind: `${def.kind}@${def.version}`, params, instruments: a.instruments, causation: null });
    return { strategyId, revisionId };
  },
});

export const revise = app.mutation({
  access: "strategies.write",
  args: { strategyId: s.string(), params: s.optional(s.record(s.unknown())), instruments: s.optional(s.array(s.string(), { minItems: 1, maxItems: 20 })), note: s.string({ minLength: 1, maxLength: 2000 }) },
  returns: s.string(),
  capability: { name: "strategies.revise", description: "Make a new immutable revision with changed parameters or instruments. Running assignments are not moved." },
  handler: async (ctx, a) => {
    const st = await ctx.db.get(strategies, a.strategyId);
    if (!st) fail("NOT_FOUND", "No such strategy.");
    const [prev] = await ctx.db.find(revisions, { strategyId: st.id, revision: st.currentRevision }, { limit: 1 });
    const instrumentsNext = a.instruments ?? prev.instruments;
    const { def, params } = validate(st.kind, { ...(prev.params as Record<string, unknown>), ...(a.params ?? {}) }, instrumentsNext);
    for (const k of instrumentsNext) await requireInstrument(ctx, k);
    const now = Date.now();
    const revision = st.currentRevision + 1;
    const id = await ctx.db.insert(revisions, { strategyId: st.id, revision, kind: def.kind, kindVersion: def.version, params, instruments: instrumentsNext, interval: prev.interval, note: a.note, createdBy: actorOf(ctx), createdAt: now });
    await ctx.db.patch(strategies, st.id, { currentRevision: revision, updatedAt: now });
    await record(ctx, "strategy", st.id, "strategy.revised", { strategy: st.id, revision: id, from: prev.id, params, instruments: instrumentsNext, note: a.note, causation: prev.id });
    return id;
  },
});

export const assign = app.mutation({
  access: "strategies.write",
  args: { revisionId: s.string(), accountId: s.string() },
  returns: s.string(),
  capability: { name: "assignments.create", description: "Run a strategy revision autonomously against a simulation or paper account. Every proposal it makes still passes the risk engine." },
  handler: async (ctx, { revisionId, accountId }) => {
    const rev = await ctx.db.get(revisions, revisionId);
    if (!rev) fail("NOT_FOUND", "No such revision.");
    const account = await ctx.db.get(accounts, accountId);
    if (!account) fail("NOT_FOUND", "No such account.");
    if (account.mode === "live" && !ctx.auth.has("trading.live.authorize")) fail("FORBIDDEN", "Only a person who may authorize live trading can assign a strategy to a live account.");
    if (account.mode === "live" && ctx.auth.principal?.type !== "user") fail("FORBIDDEN", "Only a person can assign a strategy to a live account.");
    const def = STRATEGIES[rev.kind];
    const signalOnly = rev.kind === "cross_market" ? rev.instruments.slice(1) : [];
    for (const key of rev.instruments) {
      const ins = await requireInstrument(ctx, key);
      if (!signalOnly.includes(key) && ins.venue !== account.venue) fail("FAILED_PRECONDITION", `${key} trades on ${ins.venue}; account "${account.name}" is on ${account.venue}. Balances on different venues are not transferable: use an account on ${ins.venue}.`);
    }
    const running = (await ctx.db.find(assignments, { revisionId, accountId })).find((x) => x.status !== "stopped");
    if (running) fail("FAILED_PRECONDITION", "This revision already runs on this account.");
    const now = Date.now();
    const id = await ctx.db.insert(assignments, { strategyId: rev.strategyId, revisionId, accountId, instruments: rev.instruments, interval: rev.interval, status: "active", state: {}, lastBarStart: 0, decisions: 0, holds: 0, createdBy: actorOf(ctx), createdAt: now, updatedAt: now });
    await record(ctx, "strategy", rev.strategyId, "assignment.started", { assignment: id, revision: revisionId, account: accountId, mode: account.mode, strategy: `${def.kind}@${def.version}`, causation: revisionId });
    return id;
  },
});

export const setStatus = app.mutation({
  access: "strategies.write",
  args: { assignmentId: s.string(), status: s.enum(["active", "paused", "stopped"]) },
  returns: s.null(),
  capability: { name: "assignments.setstatus", description: "Pause, resume or stop an assignment. This never cancels orders or closes positions: those are separate operations." },
  handler: async (ctx, { assignmentId, status }) => {
    const a = await ctx.db.get(assignments, assignmentId);
    if (!a) fail("NOT_FOUND", "No such assignment.");
    if (a.status === "stopped") fail("FAILED_PRECONDITION", "A stopped assignment stays stopped; start a new one.");
    await ctx.db.patch(assignments, a.id, { status, updatedAt: Date.now() });
    await record(ctx, "strategy", a.strategyId, `assignment.${status}`, { assignment: a.id, account: a.accountId, from: a.status, causation: null });
    return null;
  },
});

export const listDecisions = app.query({
  access: "trading.read",
  args: { assignmentId: s.optional(s.string()), limit: s.optional(s.integer({ minimum: 1, maximum: 500 })), actionsOnly: s.optional(s.boolean()) },
  returns: s.array(s.doc(decisions)),
  capability: { name: "decisions.list", description: "Strategy decisions, newest first: the signal, the reason, the indicator values, the bars and observations they were made on, and the proposals they produced." },
  handler: async (ctx, { assignmentId, limit, actionsOnly }) => {
    const n = limit ?? 100;
    const page = assignmentId
      ? await ctx.db.query(decisions, { where: [{ field: "assignmentId", eq: assignmentId }], orderBy: [{ field: "at", direction: "desc" }], limit: actionsOnly ? 1000 : n })
      : await ctx.db.query(decisions, { orderBy: [{ field: "at", direction: "desc" }], limit: actionsOnly ? 1000 : n });
    const rows = actionsOnly ? page.records.filter((d) => d.signal !== "hold") : page.records;
    return rows.slice(0, n);
  },
});
