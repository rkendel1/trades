/**
 * Accounts, portfolios, positions, risk policy and live authorization.
 *
 * Balances belong to their venue: nothing here sums cash across venues as if it were one pool (totals are shown
 * per currency, labelled as a sum of separate accounts). An account's mode is stored state. Simulation is the
 * default. A live account cannot trade until a person authorizes it, for at most 24 hours at a time.
 */
import { fail, s } from "@feltdb/feltkit";
import { DEFAULT_LIMITS, type RiskLimits } from "../shared/risk.js";
import { accounts, app, assignments, controls, EXECUTIONS, MODES, OPEN_STATUS, orders, policies, portfolios, positions, providers, valuations } from "./app.js";
import { actorOf, isPerson, limitsFor, readControls, record, requireAccount, utcDay } from "./_util.js";
import { revalue } from "./_pipeline.js";

const BREAKERS = ["daily_loss", "drawdown"];

export const createPortfolio = app.mutation({
  access: "accounts.write",
  args: { name: s.string({ minLength: 1, maxLength: 80 }), description: s.optional(s.string({ maxLength: 500 })) },
  returns: s.string(),
  capability: { name: "portfolios.create", description: "Group accounts into a portfolio." },
  handler: async (ctx, { name, description }) => ctx.db.insert(portfolios, { name: name.trim(), description: description ?? "", createdAt: Date.now() }),
});

export const createAccount = app.mutation({
  access: "accounts.write",
  args: {
    name: s.string({ minLength: 1, maxLength: 80 }),
    mode: s.enum(MODES),
    venue: s.string({ minLength: 1, maxLength: 60 }),
    execution: s.optional(s.enum(EXECUTIONS)),
    startingCash: s.number({ minimum: 0, maximum: 1e12 }),
    currency: s.optional(s.string({ maxLength: 10 })),
    portfolioId: s.optional(s.string()),
  },
  returns: s.string(),
  capability: { name: "accounts.create", description: "Open a simulation or paper account on a venue (a live account can only be opened by a person who may authorize live trading, and cannot trade until authorized)." },
  handler: async (ctx, a) => {
    const execution = a.execution ?? "internal";
    if (a.mode === "simulation" && execution !== "internal") fail("INVALID_ARGUMENT", "A simulation account never sends orders to an exchange: its execution is internal.");
    if (a.mode === "live") {
      if (!isPerson(ctx) || !ctx.auth.has("trading.live.authorize")) fail("FORBIDDEN", "Only a person who may authorize live trading can open a live account.");
      if (execution === "internal") fail("INVALID_ARGUMENT", "A live account executes on a venue.");
    }
    if ((await ctx.db.find(accounts, { name: a.name.trim() }, { limit: 1 })).length) fail("FAILED_PRECONDITION", `An account named "${a.name.trim()}" exists.`);
    const now = Date.now();
    const id = await ctx.db.insert(accounts, {
      name: a.name.trim(),
      ...(a.portfolioId ? { portfolioId: a.portfolioId } : {}),
      mode: a.mode,
      venue: a.venue,
      execution,
      currency: a.currency ?? "USD",
      startingCash: a.startingCash,
      cash: a.startingCash,
      equity: a.startingCash,
      peakEquity: a.startingCash,
      dayStartEquity: a.startingCash,
      day: utcDay(now),
      breakers: BREAKERS.map((name) => ({ name, tripped: false })),
      createdBy: actorOf(ctx),
      createdAt: now,
      updatedAt: now,
    });
    await ctx.db.insert(policies, { accountId: id, limits: { ...DEFAULT_LIMITS }, revision: 1, updatedBy: actorOf(ctx), updatedAt: now });
    await record(ctx, "account", id, "account.created", { account: id, mode: a.mode, venue: a.venue, execution, startingCash: a.startingCash, causation: null });
    return id;
  },
});

export const listAccounts = app.query({
  access: "trading.read",
  returns: s.array(s.doc(accounts).omit("venueSnapshot").extend({ positions: s.array(s.doc(positions)), openOrders: s.integer() })),
  capability: { name: "accounts.list", description: "Accounts with mode, venue, cash, equity, breakers, live authorization, positions and open-order count." },
  handler: async (ctx) => {
    const all = await ctx.db.find(accounts, {}, { orderBy: [{ field: "createdAt", direction: "asc" }] });
    return Promise.all(
      all.map(async ({ venueSnapshot: _omit, ...a }) => ({
        ...a,
        positions: (await ctx.db.find(positions, { accountId: a.id })).filter((p) => p.qty !== 0),
        openOrders: (await ctx.db.query(orders, { where: [{ field: "accountId", eq: a.id }, { field: "status", in: [...OPEN_STATUS] }], limit: 1000 })).records.length,
      })),
    );
  },
});

export const listPortfolios = app.query({
  access: "trading.read",
  returns: s.array(s.doc(portfolios)),
  capability: { name: "portfolios.list", description: "Portfolios (groups of accounts)." },
  handler: (ctx) => ctx.db.find(portfolios, {}),
});

export const overview = app.query({
  access: "trading.read",
  returns: s.object({
    halted: s.boolean(),
    haltReason: s.optional(s.string()),
    accounts: s.integer(),
    byCurrency: s.array(s.object({ currency: s.string(), equity: s.number(), cash: s.number(), dayPnl: s.number(), accounts: s.integer() })),
    byMode: s.record(s.integer()),
    activeAssignments: s.integer(),
    openOrders: s.integer(),
    openPositions: s.integer(),
    trippedBreakers: s.array(s.object({ account: s.string(), name: s.string(), reason: s.optional(s.string()) })),
    providers: s.array(s.object({ name: s.string(), health: s.string(), lastEventAt: s.optional(s.number()) })),
    note: s.string(),
  }),
  capability: { name: "portfolio.overview", description: "The desk at a glance: equity and today's P&L per currency, modes, running strategies, open orders and positions, tripped breakers, provider health, and whether trading is halted." },
  handler: async (ctx) => {
    const all = await ctx.db.find(accounts, {});
    const c = await readControls(ctx);
    const byCurrency = new Map<string, { currency: string; equity: number; cash: number; dayPnl: number; accounts: number }>();
    const byMode: Record<string, number> = { simulation: 0, paper: 0, live: 0 };
    for (const a of all) {
      const row = byCurrency.get(a.currency) ?? { currency: a.currency, equity: 0, cash: 0, dayPnl: 0, accounts: 0 };
      row.equity += a.equity;
      row.cash += a.cash;
      row.dayPnl += a.equity - a.dayStartEquity;
      row.accounts++;
      byCurrency.set(a.currency, row);
      byMode[a.mode]++;
    }
    return {
      halted: c?.tradingHalted ?? false,
      ...(c?.haltReason ? { haltReason: c.haltReason } : {}),
      accounts: all.length,
      byCurrency: [...byCurrency.values()],
      byMode,
      activeAssignments: await ctx.db.count(assignments, { status: "active" }),
      openOrders: (await ctx.db.query(orders, { where: [{ field: "status", in: [...OPEN_STATUS] }], limit: 1000 })).records.length,
      openPositions: (await ctx.db.find(positions, {})).filter((p) => p.qty !== 0).length,
      trippedBreakers: all.flatMap((a) => a.breakers.filter((b) => b.tripped).map((b) => ({ account: a.name, name: b.name, ...(b.reason ? { reason: b.reason } : {}) }))),
      providers: (await ctx.db.find(providers, {})).map((p) => ({ name: p.name, health: p.health, ...(p.lastEventAt ? { lastEventAt: p.lastEventAt } : {}) })),
      note: "Totals add separate accounts on separate venues; balances are not transferable between them.",
    };
  },
});

export const listPositions = app.query({
  access: "trading.read",
  args: { accountId: s.optional(s.string()), includeFlat: s.optional(s.boolean()) },
  returns: s.array(s.doc(positions)),
  capability: { name: "positions.list", description: "Positions with average entry, mark, realized P&L and fees (unrealized = qty × (mark − average))." },
  handler: async (ctx, { accountId, includeFlat }) => {
    const rows = await ctx.db.find(positions, accountId ? { accountId } : {});
    return includeFlat ? rows : rows.filter((p) => p.qty !== 0);
  },
});

export const equityCurve = app.query({
  access: "trading.read",
  args: { accountId: s.string(), limit: s.optional(s.integer({ minimum: 1, maximum: 5000 })) },
  returns: s.array(s.doc(valuations)),
  capability: { name: "accounts.equity", description: "An account's equity, cash and exposure over time (one point per closed minute while it trades)." },
  handler: async (ctx, { accountId, limit }) => {
    // A page holds at most 1,000 records: follow the cursor up to the limit asked for.
    const want = limit ?? 1440;
    const out: Array<Awaited<ReturnType<typeof ctx.db.query<typeof valuations>>>["records"][number]> = [];
    let cursor: string | undefined;
    do {
      const page = await ctx.db.query(valuations, { where: [{ field: "accountId", eq: accountId }], orderBy: [{ field: "t", direction: "desc" }], limit: Math.min(1000, want - out.length), ...(cursor ? { cursor } : {}) });
      out.push(...page.records);
      cursor = page.nextCursor;
    } while (cursor && out.length < want);
    return out.reverse();
  },
});

// ---- Risk policy --------------------------------------------------------------------------------------------

const Limits = s.object(Object.fromEntries(Object.entries(DEFAULT_LIMITS).map(([k, v]) => [k, typeof v === "boolean" ? s.boolean() : s.number()])) as Record<keyof RiskLimits, ReturnType<typeof s.number>>);

export const getLimits = app.query({
  access: "trading.read",
  args: { accountId: s.string() },
  returns: s.object({ limits: Limits, defaults: Limits, revision: s.integer() }),
  capability: { name: "risk.limits", description: "An account's risk limits (and the defaults)." },
  handler: async (ctx, { accountId }) => {
    const [p] = await ctx.db.find(policies, { accountId }, { limit: 1 });
    return { limits: (await limitsFor(ctx, accountId)) as never, defaults: { ...DEFAULT_LIMITS } as never, revision: p?.revision ?? 0 };
  },
});

export const setLimits = app.mutation({
  access: "risk.write",
  args: { accountId: s.string(), limits: s.record(s.union([s.number(), s.boolean()])), reason: s.string({ minLength: 1, maxLength: 500 }) },
  returns: s.integer(),
  capability: { name: "risk.setlimits", description: "Change an account's risk limits (owners only). Every change is recorded with its reason." },
  handler: async (ctx, { accountId, limits, reason }) => {
    await requireAccount(ctx, accountId);
    for (const [k, v] of Object.entries(limits)) {
      if (!(k in DEFAULT_LIMITS)) fail("INVALID_ARGUMENT", `Unknown limit ${k}`);
      if (typeof v !== typeof DEFAULT_LIMITS[k as keyof RiskLimits]) fail("INVALID_ARGUMENT", `${k} must be a ${typeof DEFAULT_LIMITS[k as keyof RiskLimits]}`);
      if (typeof v === "number" && !(v >= 0)) fail("INVALID_ARGUMENT", `${k} must be zero or more`);
    }
    if (typeof limits.maxConcentration === "number" && limits.maxConcentration > 1) fail("INVALID_ARGUMENT", "maxConcentration is a fraction (0–1)");
    if (typeof limits.maxDrawdown === "number" && limits.maxDrawdown > 1) fail("INVALID_ARGUMENT", "maxDrawdown is a fraction (0–1)");
    const [p] = await ctx.db.find(policies, { accountId }, { limit: 1 });
    const before = await limitsFor(ctx, accountId);
    const next = { ...before, ...limits };
    const revision = (p?.revision ?? 0) + 1;
    if (p) await ctx.db.patch(policies, p.id, { limits: next, revision, updatedBy: actorOf(ctx), updatedAt: Date.now() });
    else await ctx.db.insert(policies, { accountId, limits: next, revision, updatedBy: actorOf(ctx), updatedAt: Date.now() });
    await record(ctx, "account", accountId, "risk.limits.changed", { account: accountId, before, after: next, reason, revision, causation: null });
    return revision;
  },
});

export const resetBreaker = app.mutation({
  access: "controls.resume",
  args: { accountId: s.string(), name: s.enum(["daily_loss", "drawdown"]), rebasePeak: s.optional(s.boolean()), reason: s.string({ minLength: 1, maxLength: 500 }) },
  returns: s.null(),
  capability: { name: "breakers.reset", description: "Clear a tripped circuit breaker (owners only). It trips again if the limit is still breached. rebasePeak measures drawdown from current equity." },
  handler: async (ctx, { accountId, name, rebasePeak, reason }) => {
    const a = await requireAccount(ctx, accountId);
    await ctx.db.patch(accounts, a.id, { breakers: a.breakers.map((b) => (b.name === name ? { name, tripped: false } : b)), ...(rebasePeak && name === "drawdown" ? { peakEquity: a.equity } : {}), ...(name === "daily_loss" ? { dayStartEquity: a.equity } : {}), updatedAt: Date.now() });
    await record(ctx, "account", a.id, "breaker.reset", { account: a.id, breaker: name, reason, rebasePeak: rebasePeak ?? false, by: actorOf(ctx).id, causation: null });
    await revalue(ctx, [a.id], Date.now(), false);
    return null;
  },
});

// ---- Live authorization (separately authorized; never part of the default deployment) -----------------------

export const authorizeLive = app.mutation({
  access: "trading.live.authorize",
  approval: "required",
  args: { accountId: s.string(), confirmation: s.string(), hours: s.number({ minimum: 0.25, maximum: 24 }) },
  returns: s.object({ until: s.number() }),
  capability: { name: "accounts.authorizelive", description: "A person authorizes one live account to trade real money for a bounded time. Agents can only propose it; a person must approve. Requires a gateway-verified key that cannot withdraw." },
  handler: async (ctx, { accountId, confirmation, hours }) => {
    if (!isPerson(ctx)) fail("FORBIDDEN", "Only a person can authorize live trading.");
    const a = await requireAccount(ctx, accountId);
    if (a.mode !== "live") fail("FAILED_PRECONDITION", `"${a.name}" is a ${a.mode} account. Live trading needs an account opened as live.`);
    if (confirmation !== `LIVE ${a.name}`) fail("INVALID_ARGUMENT", `Type exactly: LIVE ${a.name}`);
    const now = Date.now();
    const conn = a.connection;
    if (!conn || now - conn.verifiedAt > 24 * 3_600_000) fail("FAILED_PRECONDITION", "The gateway has not verified this account's key in the last 24 hours.");
    if (conn.canWithdraw) fail("FAILED_PRECONDITION", "The connected key can withdraw funds. Connect a key restricted to trading.");
    if (!conn.canTrade) fail("FAILED_PRECONDITION", "The connected key cannot trade.");
    const c = await readControls(ctx);
    if (c?.tradingHalted) fail("FAILED_PRECONDITION", "Trading is halted. Resume it first.");
    const until = now + hours * 3_600_000;
    await ctx.db.patch(accounts, a.id, { liveAuthorization: { by: actorOf(ctx).id, at: now, until, confirmation }, updatedAt: now });
    await record(ctx, "account", a.id, "live.authorized", { account: a.id, by: actorOf(ctx).id, until, causation: null });
    return { until };
  },
});

export const revokeLive = app.mutation({
  access: "controls.halt",
  args: { accountId: s.string(), reason: s.string({ minLength: 1, maxLength: 500 }) },
  returns: s.null(),
  capability: { name: "accounts.revokelive", description: "End a live account's authorization at once (anyone who may halt trading)." },
  handler: async (ctx, { accountId, reason }) => {
    const a = await requireAccount(ctx, accountId);
    await ctx.db.patch(accounts, a.id, { liveAuthorization: undefined, updatedAt: Date.now() });
    await record(ctx, "account", a.id, "live.revoked", { account: a.id, reason, by: actorOf(ctx).id, causation: null });
    return null;
  },
});

export const getControls = app.query({
  access: "trading.read",
  returns: s.object({ tradingHalted: s.boolean(), haltReason: s.optional(s.string()), haltedBy: s.optional(s.object({ id: s.string(), type: s.string() })), haltedAt: s.optional(s.number()) }),
  capability: { name: "controls.status", description: "Whether trading is halted, why, by whom and since when." },
  handler: async (ctx) => {
    const c = await ctx.db.find(controls, { key: "global" }, { limit: 1 });
    const x = c[0];
    return { tradingHalted: x?.tradingHalted ?? false, ...(x?.haltReason ? { haltReason: x.haltReason } : {}), ...(x?.haltedBy ? { haltedBy: x.haltedBy } : {}), ...(x?.haltedAt ? { haltedAt: x.haltedAt } : {}) };
  },
});
