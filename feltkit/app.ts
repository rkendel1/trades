/**
 * Trading Engine: observe markets, decide with versioned strategies, authorize with a deterministic risk engine,
 * execute, and keep the evidence of every step.
 *
 * Responsibilities are separate capabilities with separate permissions:
 *   market intelligence   market.ts      observations, quotes, bars, providers (written only by the gateway role)
 *   strategy development  strategies.ts  definitions, immutable revisions, assignments, decisions
 *   backtesting           backtests.ts   reproducible replays through the same runtime
 *   risk authorization    _pipeline.ts + shared/risk.ts   cannot be disabled by strategies or agents
 *   order execution       orders.ts      lifecycle; internal simulated venue; external venues via the gateway
 *   positions             portfolio.ts   accounts, positions, valuations
 *   evidence              trail (below)  one audit trail; a decision chain reconstructs a trade end to end
 *
 * The gateway (gateway/, a separate process) holds every network connection and every provider credential.
 * This module never sees a credential and never calls out. Everything is stored in this environment's FeltDB.
 */
import { feltkit, s } from "@feltdb/feltkit";
import { ASSET_CLASSES, SESSIONS } from "../shared/types.js";

const READ = "trading.read";

export const app = feltkit({
  name: "trading-engine",
  description: "Autonomous multi-market trading: market data, strategies, backtests, risk-authorized execution, and full evidence.",
  roles: {
    // Read everything: markets, strategies, backtests, portfolios, orders, the evidence trail.
    viewer: [READ],
    // Run the desk in simulation and paper: strategies, backtests, assignments, proposals, cancellations, the kill
    // switch, flattening. Not: risk limits, resuming after a halt, or live trading.
    trader: [READ, "strategies.write", "backtests.run", "proposals.submit", "orders.cancel", "controls.halt", "positions.flatten", "accounts.write", "recommendations.review", "recommendations.write", "feltkit.agent.read", "feltkit.agent.write"],
    // Owns risk: sets limits, resumes trading, resets breakers, and alone may authorize a live account.
    owner: ["risk.write", "controls.resume", "trading.live.authorize", "trading.live.revoke", "retention.manage"],
    // An agent analyses and proposes. It may run backtests and submit proposals for simulation and paper accounts
    // (the risk engine judges every one); it cannot change limits, resume trading, or touch live authorization.
    agent: [READ, "backtests.run", "proposals.submit", "recommendations.write", "feltkit.agent.read", "feltkit.agent.write"],
    // The market gateway process: writes observations and venue reports, reads the orders it must execute.
    gateway: ["market.ingest", "execution.read", "execution.report"],
    // Operators configure the environment's services in Studio.
    admin: ["configuration.*", "credential.*", "intelligence.*", "apikeys.*", "jobs.*", "schedules.*", "feltkit.operations.*"],
  },
  auth: { accounts: { roles: ["viewer"] } },
  // FeltDB's operation journal (one entry per committed write) is bounded: quotes and open bars are overwritten
  // every gateway batch, and an unbounded journal would grow with every one of them (docs/RETENTION.md).
  history: { retainOperations: 100_000 },
  dev: {
    users: [
      { id: "ada", name: "Ada Lovelace", roles: ["trader", "owner", "admin"] },
      { id: "lin", name: "Lin Chen", roles: ["trader"] },
      { id: "grace", name: "Grace Hopper", roles: ["viewer"] },
    ],
  },
  services: {
    configuration: true,
    apiKeys: { roles: ["gateway"] },
  },
});

const json = s.record(s.unknown());
const actor = s.object({ id: s.string(), type: s.string() });

// ---- Market intelligence ------------------------------------------------------------------------------------

/** A market-data or execution provider and what it can actually do (declared by its adapter, never assumed). */
export const providers = app.collection(
  "providers",
  {
    name: s.string({ minLength: 1, maxLength: 60 }),
    displayName: s.string({ maxLength: 120 }),
    environment: s.enum(["public", "sandbox", "paper", "live"]),
    assetClasses: s.array(s.enum(ASSET_CLASSES)),
    capabilities: s.record(s.boolean()),
    health: s.enum(["connected", "degraded", "disconnected", "unknown"]),
    detail: s.string({ maxLength: 500 }),
    streams: s.integer(),
    reconnects: s.integer(),
    lastEventAt: s.optional(s.number()),
    lastHeartbeatAt: s.optional(s.number()),
    updatedAt: s.number(),
  },
  { unique: [["name"]] },
);

/** An instrument on one venue, as that venue describes it. The same asset on two venues is two instruments. */
export const instruments = app.collection(
  "instruments",
  {
    key: s.string({ minLength: 3, maxLength: 120 }),
    venue: s.string(),
    symbol: s.string(),
    assetClass: s.enum(ASSET_CLASSES),
    base: s.string(),
    quote: s.string(),
    priceIncrement: s.number(),
    sizeIncrement: s.number(),
    minSize: s.number(),
    minNotional: s.number(),
    session: s.enum(SESSIONS),
    contractSize: s.number(),
    settlement: s.string(),
    expiry: s.optional(s.number()),
    shortable: s.boolean(),
    status: s.enum(["online", "halted", "closed", "unknown"]),
    provider: s.string(),
    /** The provider's own description, kept as evidence. */
    raw: s.string({ maxLength: 4000 }),
    updatedAt: s.number(),
  },
  { unique: [["key"]], indexes: [{ fields: ["venue"] }, { fields: ["assetClass"] }], search: ["symbol", "base", "quote"] },
);

/** Per-stream position: sequence tracking, duplicates and gaps. */
export const streams = app.collection(
  "streams",
  {
    provider: s.string(),
    stream: s.string(),
    instrumentKey: s.string(),
    lastSequence: s.optional(s.number()),
    lastEventTime: s.number(),
    lastIngestedAt: s.number(),
    recentIds: s.array(s.string(), { maxItems: 64 }),
    events: s.integer(),
    duplicates: s.integer(),
    gaps: s.integer(),
    outOfOrder: s.integer(),
  },
  { unique: [["provider", "stream", "instrumentKey"]] },
);

/**
 * Evidence snapshots. Market data streams through the application and is not stored tick by tick: an observation
 * is written only when something acts on it (a decision, a risk verdict, a fill) or an agent captures it to cite.
 * Each keeps what the venue said (raw), when, when the gateway received it, and why it was captured.
 */
export const observations = app.collection(
  "observations",
  {
    kind: s.enum(["quote", "trade", "status"]),
    provider: s.string(),
    instrumentKey: s.string(),
    stream: s.string(),
    sequence: s.optional(s.number()),
    eventTime: s.number(),
    receivedAt: s.number(),
    capturedAt: s.number(),
    data: json,
    raw: s.string({ maxLength: 8_000 }),
    latencyMs: s.number(),
    reason: s.enum(["decision", "risk", "fill", "capture"]),
  },
  { indexes: [{ fields: ["instrumentKey", "eventTime"], directions: ["asc", "desc"] }] },
);

/**
 * Live state: the latest quote per instrument, overwritten on every batch (one record per instrument, not a
 * history). What decisions and fills read; its age is always checked against now.
 */
export const quotes = app.collection(
  "quotes",
  {
    instrumentKey: s.string(),
    provider: s.string(),
    bid: s.number(),
    ask: s.number(),
    bidSize: s.optional(s.number()),
    askSize: s.optional(s.number()),
    last: s.optional(s.number()),
    stream: s.string(),
    sequence: s.optional(s.number()),
    eventTime: s.number(),
    receivedAt: s.number(),
    ingestedAt: s.number(),
    /** The venue's message for this quote, kept until the next one replaces it (or a snapshot captures it). */
    raw: s.string({ maxLength: 8_000 }),
  },
  { unique: [["instrumentKey"]] },
);

/**
 * Bars per instrument and interval: built from the trade stream (the trades themselves are not stored) or imported
 * history. Live bars are rolling data, purged after the retention window; imported datasets are kept.
 */
export const bars = app.collection(
  "bars",
  {
    instrumentKey: s.string(),
    interval: s.integer(),
    start: s.number(),
    open: s.number(),
    high: s.number(),
    low: s.number(),
    close: s.number(),
    volume: s.number(),
    trades: s.integer(),
    closed: s.boolean(),
    source: s.enum(["trades", "provider"]),
    provider: s.optional(s.string()),
    dataset: s.optional(s.string()),
  },
  { unique: [["instrumentKey", "interval", "start"]], indexes: [{ fields: ["instrumentKey", "interval", "start"], directions: ["asc", "asc", "desc"] }, { fields: ["closed"] }, { fields: ["source", "start"] }] },
);

/** A historical import: where its bars came from. */
export const datasets = app.collection(
  "datasets",
  {
    name: s.string(),
    instrumentKey: s.string(),
    interval: s.integer(),
    from: s.number(),
    to: s.number(),
    count: s.integer(),
    provider: s.string(),
    endpoint: s.string(),
    importedAt: s.number(),
    importedBy: s.string(),
  },
  { unique: [["name"]] },
);

// ---- Strategy development -----------------------------------------------------------------------------------

/** A named strategy. Its logic and parameters live in immutable revisions. */
export const strategies = app.collection(
  "strategies",
  {
    name: s.string({ minLength: 1, maxLength: 120 }),
    kind: s.string(),
    description: s.string({ maxLength: 2000 }),
    currentRevision: s.integer(),
    createdBy: actor,
    createdAt: s.number(),
    updatedAt: s.number(),
  },
  { unique: [["name"]] },
);

/** One immutable version of a strategy: the definition version, the parameters, the instruments. */
export const revisions = app.collection(
  "revisions",
  {
    strategyId: s.ref("strategies"),
    revision: s.integer(),
    kind: s.string(),
    kindVersion: s.string(),
    params: json,
    instruments: s.array(s.string(), { minItems: 1, maxItems: 20 }),
    interval: s.integer(),
    note: s.string({ maxLength: 2000 }),
    createdBy: actor,
    createdAt: s.number(),
  },
  { unique: [["strategyId", "revision"]], indexes: [{ fields: ["strategyId"] }] },
);

/** A revision running against an account. Pausing or stopping it never cancels orders or closes positions. */
export const assignments = app.collection(
  "assignments",
  {
    strategyId: s.ref("strategies"),
    revisionId: s.ref("revisions"),
    accountId: s.ref("accounts"),
    instruments: s.array(s.string(), { minItems: 1, maxItems: 20 }),
    interval: s.integer(),
    status: s.enum(["active", "paused", "stopped"]),
    state: json,
    lastBarStart: s.number(),
    /** Decisions that proposed something (each kept as a record). */
    decisions: s.integer(),
    /** Evaluations that held: counted, not stored one by one. */
    holds: s.integer(),
    /** The most recent evaluation, whatever it was (live state, overwritten every bar). */
    lastEvaluation: s.optional(s.object({ at: s.number(), barStart: s.number(), signal: s.string(), reason: s.string(), indicators: s.record(s.number()) })),
    createdBy: actor,
    createdAt: s.number(),
    updatedAt: s.number(),
  },
  { indexes: [{ fields: ["status"] }, { fields: ["accountId"] }, { fields: ["strategyId"] }] },
);

/**
 * A decision that acted (proposed at least one order), with everything it acted on embedded: the indicator
 * values, the closed bars it saw (compact [start, open, high, low, close, volume] rows, so the decision stays
 * explainable after live bars are purged) and the evidence snapshot of the quote at that moment.
 * Evaluations that hold are not stored one by one (see assignments.holds / lastEvaluation).
 */
export const decisions = app.collection(
  "decisions",
  {
    assignmentId: s.ref("assignments"),
    revisionId: s.string(),
    accountId: s.string(),
    barStart: s.number(),
    at: s.number(),
    signal: s.string(),
    reason: s.string({ maxLength: 1000 }),
    indicators: s.record(s.number()),
    intents: s.array(json, { maxItems: 20 }),
    inputs: s.record(s.array(s.array(s.number()), { maxItems: 250 })),
    observationIds: s.array(s.string(), { maxItems: 20 }),
    proposalIds: s.array(s.string(), { maxItems: 20 }),
  },
  { indexes: [{ fields: ["assignmentId", "at"], directions: ["asc", "desc"] }, { fields: ["at"] }] },
);

// ---- Accounts, risk and controls ----------------------------------------------------------------------------

export const MODES = ["simulation", "paper", "live"] as const;
export const EXECUTIONS = ["internal", "alpaca"] as const;

export const portfolios = app.collection("portfolios", { name: s.string({ minLength: 1, maxLength: 80 }), description: s.string({ maxLength: 500 }), createdAt: s.number() }, { unique: [["name"]] });

const breaker = s.object({ name: s.string(), tripped: s.boolean(), reason: s.optional(s.string()), at: s.optional(s.number()) });

/**
 * A trading account on one venue. Balances belong to their venue: they are never assumed transferable.
 * `mode` is stored state: restarts and migrations never change it; only `accounts.authorizelive` makes a live
 * account tradeable, for a bounded time.
 */
export const accounts = app.collection(
  "accounts",
  {
    name: s.string({ minLength: 1, maxLength: 80 }),
    portfolioId: s.optional(s.string()),
    mode: s.enum(MODES),
    venue: s.string(),
    execution: s.enum(EXECUTIONS),
    currency: s.string(),
    startingCash: s.number(),
    cash: s.number(),
    equity: s.number(),
    peakEquity: s.number(),
    dayStartEquity: s.number(),
    day: s.integer(),
    breakers: s.array(breaker, { maxItems: 10 }),
    /** For an external venue: what the gateway verified about its key (never the key itself). */
    connection: s.optional(s.object({ provider: s.string(), canTrade: s.boolean(), canWithdraw: s.boolean(), verifiedAt: s.number(), detail: s.string() })),
    liveAuthorization: s.optional(s.object({ by: s.string(), at: s.number(), until: s.number(), confirmation: s.string() })),
    /** The venue's own view, from the last reconciliation. */
    venueSnapshot: s.optional(json),
    createdBy: actor,
    createdAt: s.number(),
    updatedAt: s.number(),
  },
  { unique: [["name"]], indexes: [{ fields: ["mode"] }] },
);

/** Risk limits per account (shared/risk.ts RiskLimits). Every change is in the trail. */
export const policies = app.collection(
  "policies",
  { accountId: s.ref("accounts"), limits: s.record(s.union([s.number(), s.boolean()])), revision: s.integer(), updatedBy: actor, updatedAt: s.number() },
  { unique: [["accountId"]] },
);

/** The global controls: one record. Halting stops new orders; it does not cancel or close anything by itself. */
export const controls = app.collection(
  "controls",
  {
    key: s.literal("global"),
    tradingHalted: s.boolean(),
    haltReason: s.optional(s.string()),
    haltedBy: s.optional(actor),
    haltedAt: s.optional(s.number()),
    /** Retention windows for rolling data (feltkit/retention.ts); absent = the defaults there. */
    retention: s.optional(s.object({ liveBarDays: s.number(), valuationMinuteDays: s.number(), valuationHourlyDays: s.number() })),
    /** Equity points older than this have been downsampled already (the purge resumes here, never rescans). */
    valuationsDownsampledThrough: s.optional(s.number()),
    updatedAt: s.number(),
  },
  { unique: [["key"]] },
);

// ---- Execution ----------------------------------------------------------------------------------------------

/** A proposal and the risk engine's full judgement of it, approved or not. */
export const proposals = app.collection(
  "proposals",
  {
    accountId: s.ref("accounts"),
    assignmentId: s.optional(s.string()),
    decisionId: s.optional(s.string()),
    origin: s.enum(["strategy", "agent", "person", "operator"]),
    submittedBy: actor,
    instrumentKey: s.string(),
    intent: json,
    intentKey: s.string(),
    approved: s.boolean(),
    checks: s.array(s.object({ rule: s.string(), passed: s.boolean(), detail: s.string() }), { maxItems: 60 }),
    reasons: s.array(s.string(), { maxItems: 60 }),
    quoteObservationId: s.optional(s.string()),
    orderId: s.optional(s.string()),
    createdAt: s.number(),
  },
  { indexes: [{ fields: ["accountId", "createdAt"], directions: ["asc", "desc"] }, { fields: ["intentKey"] }, { fields: ["approved"] }] },
);

export const ORDER_STATUS = ["authorized", "submitting", "open", "partially_filled", "filled", "cancel_requested", "cancelled", "rejected", "expired", "unknown"] as const;
export const OPEN_STATUS = ["authorized", "submitting", "open", "partially_filled", "cancel_requested", "unknown"] as const;

/**
 * An authorized order and its lifecycle. A request that returned is not a fill: status moves on venue reports
 * (or the simulated venue's fills), and `unknown` is never read as success.
 */
export const orders = app.collection(
  "orders",
  {
    accountId: s.ref("accounts"),
    proposalId: s.ref("proposals"),
    instrumentKey: s.string(),
    venue: s.string(),
    execution: s.enum(EXECUTIONS),
    mode: s.enum(MODES),
    side: s.enum(["buy", "sell"]),
    type: s.enum(["market", "limit", "stop"]),
    qty: s.number(),
    limitPrice: s.optional(s.number()),
    stopPrice: s.optional(s.number()),
    reduceOnly: s.boolean(),
    filledQty: s.number(),
    avgFillPrice: s.number(),
    fees: s.number(),
    status: s.enum(ORDER_STATUS),
    /** Sent to the venue as its client order id: a retried submission is recognised, never doubled. */
    clientOrderId: s.string(),
    venueOrderId: s.optional(s.string()),
    acceptedAt: s.number(),
    expiresAt: s.optional(s.number()),
    history: s.array(s.object({ status: s.string(), at: s.number(), source: s.string(), detail: s.string() }), { maxItems: 50 }),
    updatedAt: s.number(),
  },
  { unique: [["clientOrderId"]], indexes: [{ fields: ["status"] }, { fields: ["accountId", "acceptedAt"], directions: ["asc", "desc"] }, { fields: ["instrumentKey", "status"] }, { fields: ["execution", "status"] }] },
);

export const fills = app.collection(
  "fills",
  {
    orderId: s.ref("orders"),
    accountId: s.string(),
    instrumentKey: s.string(),
    side: s.enum(["buy", "sell"]),
    qty: s.number(),
    price: s.number(),
    fee: s.number(),
    liquidity: s.enum(["maker", "taker"]),
    time: s.number(),
    source: s.enum(["simulated", "venue"]),
    /** Venue's fill id, or `sim:<observation id>`: a fill reported twice is recorded once. */
    fillKey: s.string(),
    observationId: s.optional(s.string()),
    raw: s.optional(s.string({ maxLength: 4000 })),
  },
  { unique: [["fillKey"]], indexes: [{ fields: ["orderId"] }, { fields: ["accountId", "time"], directions: ["asc", "desc"] }] },
);

export const positions = app.collection(
  "positions",
  {
    accountId: s.ref("accounts"),
    instrumentKey: s.string(),
    venue: s.string(),
    qty: s.number(),
    avgPrice: s.number(),
    realizedPnl: s.number(),
    fees: s.number(),
    mark: s.number(),
    markTime: s.number(),
    updatedAt: s.number(),
  },
  { unique: [["accountId", "instrumentKey"]], indexes: [{ fields: ["accountId"] }] },
);

/** Equity over time per account: one point per closed minute while it trades; downsampled to hourly by retention. */
export const valuations = app.collection(
  "valuations",
  { accountId: s.string(), t: s.number(), equity: s.number(), cash: s.number(), exposure: s.number(), unrealizedPnl: s.number(), realizedPnl: s.number() },
  { unique: [["accountId", "t"]], indexes: [{ fields: ["accountId", "t"], directions: ["asc", "desc"] }, { fields: ["t"] }] },
);

// ---- Research, intelligence, usage --------------------------------------------------------------------------

export const backtests = app.collection(
  "backtests",
  {
    name: s.string({ maxLength: 160 }),
    strategyId: s.optional(s.string()),
    revisionId: s.optional(s.string()),
    kind: s.string(),
    kindVersion: s.string(),
    params: json,
    instruments: s.array(s.string()),
    interval: s.integer(),
    from: s.number(),
    to: s.number(),
    bars: s.integer(),
    startingCash: s.number(),
    assumptions: json,
    limits: json,
    fingerprint: s.string(),
    datasetFingerprint: s.string(),
    metrics: json,
    curve: s.array(s.object({ t: s.number(), equity: s.number(), exposure: s.number() }), { maxItems: 500 }),
    trips: s.array(json, { maxItems: 500 }),
    orders: s.object({ total: s.integer(), approved: s.integer(), rejected: s.integer(), topRejections: s.array(s.object({ reason: s.string(), count: s.integer() }), { maxItems: 10 }) }),
    decisions: s.object({ total: s.integer(), bySignal: s.record(s.integer()) }),
    assumptionsStated: s.array(s.string()),
    durationMs: s.number(),
    requestedBy: actor,
    createdAt: s.number(),
  },
  { indexes: [{ fields: ["strategyId"] }, { fields: ["createdAt"] }, { fields: ["fingerprint"] }] },
);

/**
 * A model's (or a person's) recommendation: a hypothesis, never a market fact. It must cite the observations,
 * bars, backtests or decisions it rests on; it changes nothing by itself.
 */
export const recommendations = app.collection(
  "recommendations",
  {
    kind: s.enum(["opportunity", "strategy_proposal", "parameter_change", "deterioration", "comparison", "note"]),
    summary: s.string({ minLength: 1, maxLength: 300 }),
    rationale: s.string({ maxLength: 8000 }),
    cites: s.object({ observations: s.array(s.string(), { maxItems: 100 }), bars: s.array(s.string(), { maxItems: 100 }), backtests: s.array(s.string(), { maxItems: 20 }), decisions: s.array(s.string(), { maxItems: 50 }) }),
    proposal: s.optional(json),
    status: s.enum(["open", "accepted", "dismissed"]),
    author: actor,
    model: s.optional(s.string({ maxLength: 120 })),
    reviewedBy: s.optional(actor),
    reviewNote: s.optional(s.string({ maxLength: 2000 })),
    createdAt: s.number(),
  },
  { indexes: [{ fields: ["status"] }, { fields: ["createdAt"] }] },
);

/** Usage, per UTC day and metric: what commercial packaging decisions would rest on. */
export const usage = app.collection("usage", { day: s.string(), metric: s.string(), count: s.number() }, { unique: [["day", "metric"]], indexes: [{ fields: ["day"] }] });

/**
 * The evidence trail. A chain is one proposal's life: the decision and observations behind it, the risk verdict,
 * the order, every fill and position change. Other subjects: accounts, strategies, the system, markets,
 * recommendations.
 */
export const trail = app.auditTrail("trail", { subjects: ["chain", "account", "strategy", "system", "market", "recommendation"] as const });
