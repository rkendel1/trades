/**
 * Market intelligence: what the venues said, when, and how good it is. Written only by the gateway role.
 *
 * `market.ingest` is the one entry point for live data. In one transaction it: deduplicates per stream, tracks
 * sequences, gaps and out-of-order events, persists observations with their raw payloads, updates the latest
 * quotes, builds bars from trades, lets the simulated venue fill resting orders against the new quotes, closes bars,
 * runs the strategies whose bar closed, and revalues accounts. A batch commits whole or not at all.
 */
import { fail, s } from "@feltdb/feltkit";
import type { MutationCtx } from "@feltdb/feltkit";
import { alignTo } from "../shared/types.js";
import { ASSET_CLASSES, SESSIONS } from "../shared/types.js";
import { accounts, app, bars, datasets, instruments, observations, positions, providers, quotes, streams } from "./app.js";
import { evaluateBar, revalue, simulate } from "./_pipeline.js";
import { actorOf, bump, record } from "./_util.js";

const BAR_MS = 60_000;
/** A bar closes this long after its end if no later trade closed it first. */
const CLOSE_GRACE_MS = 2_000;
export const STALE_AFTER_MS = 5_000;

const Quote = s.object({ bid: s.number(), ask: s.number(), bidSize: s.optional(s.number()), askSize: s.optional(s.number()), last: s.optional(s.number()) });
const Trade = s.object({ price: s.number(), size: s.number(), side: s.optional(s.enum(["buy", "sell"])) });
const Status = s.object({ state: s.enum(["online", "halted", "closed", "unknown"]), detail: s.optional(s.string({ maxLength: 500 })) });

const Event = s.object({
  kind: s.enum(["quote", "trade", "status"]),
  provider: s.string({ maxLength: 60 }),
  instrumentKey: s.string({ maxLength: 120 }),
  stream: s.string({ maxLength: 120 }),
  sequence: s.optional(s.number()),
  /** The provider's sequence numbers count every message of this stream: a jump is a gap. */
  contiguous: s.optional(s.boolean()),
  providerEventId: s.optional(s.string({ maxLength: 120 })),
  eventTime: s.number(),
  receivedAt: s.number(),
  quote: s.optional(Quote),
  trade: s.optional(Trade),
  status: s.optional(Status),
  raw: s.string({ maxLength: 8_000 }),
});

type StreamDoc = NonNullable<Awaited<ReturnType<typeof loadStream>>>;

async function loadStream(ctx: MutationCtx, provider: string, stream: string, instrumentKey: string) {
  const [st] = await ctx.db.find(streams, { provider, stream, instrumentKey }, { limit: 1 });
  return st ?? null;
}

const IngestResult = s.object({
  received: s.integer(),
  stored: s.integer(),
  duplicates: s.integer(),
  gaps: s.integer(),
  outOfOrder: s.integer(),
  barsClosed: s.integer(),
  decisions: s.integer(),
  fills: s.integer(),
});

export const ingest = app.mutation({
  access: "market.ingest",
  args: { gateway: s.string({ maxLength: 120 }), events: s.array(Event, { maxItems: 1000 }) },
  returns: IngestResult,
  capability: { name: "market.ingest", description: "Gateway only: persist a batch of normalized market observations and run the trading pipeline on it." },
  handler: async (ctx, { gateway, events }) => {
    const now = Date.now();
    const batch = `${gateway}:${ctx.requestId}`;
    const result = { received: events.length, stored: 0, duplicates: 0, gaps: 0, outOfOrder: 0, barsClosed: 0, decisions: 0, fills: 0 };
    const streamCache = new Map<string, { doc: StreamDoc | null; next: Omit<StreamDoc, "id" | "__version"> }>();
    const accepted: Array<(typeof events)[number] & { gapBefore: boolean }> = [];

    // 1. Per-stream dedupe, sequences, ordering.
    for (const e of events) {
      const k = `${e.provider}|${e.stream}|${e.instrumentKey}`;
      let entry = streamCache.get(k);
      if (!entry) {
        const doc = await loadStream(ctx, e.provider, e.stream, e.instrumentKey);
        const next = doc
          ? { provider: doc.provider, stream: doc.stream, instrumentKey: doc.instrumentKey, lastSequence: doc.lastSequence, lastEventTime: doc.lastEventTime, lastIngestedAt: doc.lastIngestedAt, recentIds: [...doc.recentIds], events: doc.events, duplicates: doc.duplicates, gaps: doc.gaps, outOfOrder: doc.outOfOrder }
          : { provider: e.provider, stream: e.stream, instrumentKey: e.instrumentKey, lastSequence: undefined, lastEventTime: 0, lastIngestedAt: 0, recentIds: [] as string[], events: 0, duplicates: 0, gaps: 0, outOfOrder: 0 };
        entry = { doc, next };
        streamCache.set(k, entry);
      }
      const st = entry.next;
      const dupSeq = e.sequence !== undefined && st.lastSequence !== undefined && e.sequence <= st.lastSequence;
      const dupId = e.providerEventId !== undefined && st.recentIds.includes(e.providerEventId);
      if (dupSeq || dupId) {
        st.duplicates++;
        result.duplicates++;
        continue;
      }
      const gap = e.contiguous === true && e.sequence !== undefined && st.lastSequence !== undefined && e.sequence > st.lastSequence + 1;
      if (gap) {
        st.gaps++;
        result.gaps++;
      }
      if (e.eventTime < st.lastEventTime) {
        st.outOfOrder++;
        result.outOfOrder++;
      }
      if (e.sequence !== undefined) st.lastSequence = e.sequence;
      if (e.providerEventId) st.recentIds = [...st.recentIds, e.providerEventId].slice(-64);
      st.lastEventTime = Math.max(st.lastEventTime, e.eventTime);
      st.lastIngestedAt = now;
      st.events++;
      accepted.push({ ...e, gapBefore: gap });
    }
    for (const { doc, next } of streamCache.values()) {
      const clean = { ...next, ...(next.lastSequence === undefined ? {} : { lastSequence: next.lastSequence }) };
      if (clean.lastSequence === undefined) delete (clean as { lastSequence?: number }).lastSequence;
      if (doc) await ctx.db.patch(streams, doc.id, clean);
      else await ctx.db.insert(streams, clean);
    }
    if (result.gaps) await record(ctx, "market", gateway, "data.gap", { gaps: result.gaps, batch, causation: null });

    // 2. Group per instrument: the latest quote, every trade, every status.
    const latestQuote = new Map<string, (typeof accepted)[number]>();
    const tradesBy = new Map<string, Array<(typeof accepted)[number]>>();
    for (const e of accepted) {
      if (e.kind === "quote" && e.quote) {
        const prev = latestQuote.get(e.instrumentKey);
        if (!prev || e.eventTime >= prev.eventTime) latestQuote.set(e.instrumentKey, e);
      } else if (e.kind === "trade" && e.trade) {
        tradesBy.set(e.instrumentKey, [...(tradesBy.get(e.instrumentKey) ?? []), e]);
      } else if (e.kind === "status" && e.status) {
        const [ins] = await ctx.db.find(instruments, { key: e.instrumentKey }, { limit: 1 });
        if (ins && ins.status !== e.status.state) {
          await ctx.db.patch(instruments, ins.id, { status: e.status.state, updatedAt: now });
          await record(ctx, "market", e.instrumentKey, "instrument.status", { instrument: e.instrumentKey, from: ins.status, to: e.status.state, detail: e.status.detail ?? "", causation: null });
        }
        await ctx.db.insert(observations, { kind: "status", provider: e.provider, instrumentKey: e.instrumentKey, stream: e.stream, eventTime: e.eventTime, receivedAt: e.receivedAt, ingestedAt: now, data: { ...e.status }, raw: e.raw, latencyMs: e.receivedAt - e.eventTime, gapBefore: e.gapBefore, derived: false, batch });
        result.stored++;
      }
    }

    // 3. Trades → one observation per instrument per batch → bars.
    const closedBars: Array<{ id: string; instrumentKey: string; interval: number; start: number; observationIds: string[] }> = [];
    for (const [key, list] of tradesBy) {
      list.sort((a, b) => a.eventTime - b.eventTime);
      const obsId = await ctx.db.insert(observations, {
        kind: "trade",
        provider: list[0].provider,
        instrumentKey: key,
        stream: list[0].stream,
        ...(list[list.length - 1].sequence !== undefined ? { sequence: list[list.length - 1].sequence } : {}),
        eventTime: list[list.length - 1].eventTime,
        receivedAt: list[list.length - 1].receivedAt,
        ingestedAt: now,
        data: { trades: list.slice(-500).map((t) => ({ ...t.trade, t: t.eventTime, id: t.providerEventId ?? null, seq: t.sequence ?? null })), count: list.length },
        raw: list.map((t) => t.raw).join("\n").slice(0, 16_000),
        latencyMs: list[list.length - 1].receivedAt - list[list.length - 1].eventTime,
        gapBefore: list.some((t) => t.gapBefore),
        derived: false,
        batch,
      });
      result.stored++;
      let [open] = await ctx.db.find(bars, { instrumentKey: key, interval: BAR_MS, closed: false }, { limit: 1 });
      for (const t of list) {
        const start = alignTo(t.eventTime, BAR_MS);
        if (open && start < open.start) {
          result.outOfOrder++;
          continue; // a late trade for a bar already closed: closed bars are immutable (backtests rely on it)
        }
        if (open && start > open.start) {
          await ctx.db.patch(bars, open.id, { closed: true });
          closedBars.push({ id: open.id, instrumentKey: key, interval: BAR_MS, start: open.start, observationIds: open.observationIds });
          open = null as never;
        }
        const { price, size } = t.trade!;
        if (!open) {
          const [existing] = await ctx.db.find(bars, { instrumentKey: key, interval: BAR_MS, start }, { limit: 1 });
          if (existing) {
            result.outOfOrder++;
            continue;
          }
          const id = await ctx.db.insert(bars, { instrumentKey: key, interval: BAR_MS, start, open: price, high: price, low: price, close: price, volume: size, trades: 1, closed: false, source: "trades", observationIds: [obsId] });
          open = (await ctx.db.get(bars, id))!;
        } else {
          const observationIds = open.observationIds.includes(obsId) ? open.observationIds : [...open.observationIds, obsId].slice(-200);
          const next = { high: Math.max(open.high, price), low: Math.min(open.low, price), close: price, volume: open.volume + size, trades: open.trades + 1, observationIds };
          await ctx.db.patch(bars, open.id, next);
          open = { ...open, ...next };
        }
      }
    }

    // 4. Quotes → latest quote → simulated venue fills.
    for (const [key, e] of latestQuote) {
      const q = e.quote!;
      const obsId = await ctx.db.insert(observations, {
        kind: "quote",
        provider: e.provider,
        instrumentKey: key,
        stream: e.stream,
        ...(e.sequence !== undefined ? { sequence: e.sequence } : {}),
        ...(e.providerEventId ? { providerEventId: e.providerEventId } : {}),
        eventTime: e.eventTime,
        receivedAt: e.receivedAt,
        ingestedAt: now,
        data: { ...q },
        raw: e.raw,
        latencyMs: e.receivedAt - e.eventTime,
        gapBefore: e.gapBefore,
        derived: false,
        batch,
      });
      result.stored++;
      const [cur] = await ctx.db.find(quotes, { instrumentKey: key }, { limit: 1 });
      if (cur && cur.eventTime > e.eventTime) {
        result.outOfOrder++;
        continue; // never replace a newer quote with an older one
      }
      const row = { instrumentKey: key, provider: e.provider, bid: q.bid, ask: q.ask, ...(q.bidSize !== undefined ? { bidSize: q.bidSize } : {}), ...(q.askSize !== undefined ? { askSize: q.askSize } : {}), ...(q.last !== undefined ? { last: q.last } : {}), eventTime: e.eventTime, receivedAt: e.receivedAt, ingestedAt: now, observationId: obsId };
      if (cur) await ctx.db.replace(quotes, cur.id, row);
      else await ctx.db.insert(quotes, row);
      result.fills += await simulate(ctx, key, { time: e.eventTime, bid: q.bid, ask: q.ask, bidSize: q.bidSize, askSize: q.askSize, last: q.last }, obsId, now);
    }

    // 5. Bars whose time has passed close even without a later trade.
    for (const b of await ctx.db.find(bars, { closed: false })) {
      if (b.start + b.interval + CLOSE_GRACE_MS <= now && !closedBars.some((c) => c.id === b.id)) {
        await ctx.db.patch(bars, b.id, { closed: true });
        closedBars.push({ id: b.id, instrumentKey: b.instrumentKey, interval: b.interval, start: b.start, observationIds: b.observationIds });
      }
    }
    result.barsClosed = closedBars.length;

    // 6. Strategies decide on closed bars (oldest first), then accounts are revalued.
    closedBars.sort((a, b) => a.start - b.start);
    for (const b of closedBars) result.decisions += (await evaluateBar(ctx, b, now)).length;
    const touched = new Set((await ctx.db.find(positions, {})).map((p) => p.accountId));
    if (touched.size) await revalue(ctx, [...touched], now, closedBars.length > 0);

    // 7. Provider liveness and usage.
    for (const name of new Set(accepted.map((e) => e.provider))) {
      const [p] = await ctx.db.find(providers, { name }, { limit: 1 });
      if (p) await ctx.db.patch(providers, p.id, { lastEventAt: now, updatedAt: now });
    }
    await bump(ctx, "observations.received", events.length, now);
    await bump(ctx, "observations.stored", result.stored, now);
    return result;
  },
});

/** Gateway: register or update a provider's declared capabilities and health. */
export const reportProvider = app.mutation({
  access: "market.ingest",
  args: {
    name: s.string({ minLength: 1, maxLength: 60 }),
    displayName: s.string({ maxLength: 120 }),
    environment: s.enum(["public", "sandbox", "paper", "live"]),
    assetClasses: s.array(s.enum(ASSET_CLASSES)),
    capabilities: s.record(s.boolean()),
    health: s.enum(["connected", "degraded", "disconnected", "unknown"]),
    detail: s.string({ maxLength: 500 }),
    streams: s.integer(),
    reconnects: s.integer(),
    heartbeatAt: s.optional(s.number()),
  },
  returns: s.string(),
  capability: { name: "providers.report", description: "Gateway only: declare a provider's capabilities and report its health." },
  handler: async (ctx, a) => {
    const now = Date.now();
    const [p] = await ctx.db.find(providers, { name: a.name }, { limit: 1 });
    const row = { name: a.name, displayName: a.displayName, environment: a.environment, assetClasses: a.assetClasses, capabilities: a.capabilities, health: a.health, detail: a.detail, streams: a.streams, reconnects: a.reconnects, ...(a.heartbeatAt ? { lastHeartbeatAt: a.heartbeatAt } : {}), ...(p?.lastEventAt ? { lastEventAt: p.lastEventAt } : {}), updatedAt: now };
    if (p && p.health !== a.health) await record(ctx, "system", a.name, "provider.health", { provider: a.name, from: p.health, to: a.health, detail: a.detail, causation: null });
    if (p) {
      await ctx.db.replace(providers, p.id, row);
      return p.id;
    }
    await record(ctx, "system", a.name, "provider.registered", { provider: a.name, capabilities: a.capabilities, environment: a.environment, causation: null });
    return ctx.db.insert(providers, row);
  },
});

const InstrumentIn = s.object({
  key: s.string({ minLength: 3, maxLength: 120 }),
  venue: s.string(),
  symbol: s.string(),
  assetClass: s.enum(ASSET_CLASSES),
  base: s.string(),
  quote: s.string(),
  priceIncrement: s.number({ minimum: 1e-12 }),
  sizeIncrement: s.number({ minimum: 1e-12 }),
  minSize: s.number({ minimum: 0 }),
  minNotional: s.number({ minimum: 0 }),
  session: s.enum(SESSIONS),
  contractSize: s.number({ minimum: 1e-12 }),
  settlement: s.string(),
  expiry: s.optional(s.number()),
  shortable: s.boolean(),
  status: s.enum(["online", "halted", "closed", "unknown"]),
  provider: s.string(),
  raw: s.string({ maxLength: 4000 }),
});

/** Gateway: instruments as the venue describes them (discovery). */
export const upsertInstruments = app.mutation({
  access: "market.ingest",
  args: { instruments: s.array(InstrumentIn, { maxItems: 500 }) },
  returns: s.object({ created: s.integer(), updated: s.integer() }),
  capability: { name: "instruments.upsert", description: "Gateway only: register or update instruments discovered on a venue." },
  handler: async (ctx, { instruments: list }) => {
    const now = Date.now();
    let created = 0;
    let updated = 0;
    for (const i of list) {
      const [cur] = await ctx.db.find(instruments, { key: i.key }, { limit: 1 });
      if (cur) {
        await ctx.db.replace(instruments, cur.id, { ...i, updatedAt: now });
        updated++;
      } else {
        await ctx.db.insert(instruments, { ...i, updatedAt: now });
        created++;
      }
    }
    if (created) await record(ctx, "market", "instruments", "instruments.discovered", { created, updated, causation: null });
    return { created, updated };
  },
});

/** Gateway: historical bars from a provider, kept with where they came from. Closed bars are never rewritten. */
export const importBars = app.mutation({
  access: "market.ingest",
  args: {
    dataset: s.string({ minLength: 1, maxLength: 120 }),
    instrumentKey: s.string(),
    interval: s.integer({ minimum: 1000 }),
    provider: s.string(),
    endpoint: s.string({ maxLength: 500 }),
    bars: s.array(s.object({ start: s.number(), open: s.number(), high: s.number(), low: s.number(), close: s.number(), volume: s.number(), trades: s.optional(s.integer()) }), { maxItems: 1000 }),
  },
  returns: s.object({ inserted: s.integer(), skipped: s.integer() }),
  capability: { name: "market.importbars", description: "Gateway only: store historical bars with their provenance." },
  handler: async (ctx, a) => {
    let inserted = 0;
    let skipped = 0;
    for (const b of a.bars) {
      const [exists] = await ctx.db.find(bars, { instrumentKey: a.instrumentKey, interval: a.interval, start: b.start }, { limit: 1 });
      if (exists) {
        skipped++;
        continue;
      }
      await ctx.db.insert(bars, { instrumentKey: a.instrumentKey, interval: a.interval, start: b.start, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume, trades: b.trades ?? 0, closed: true, source: "provider", observationIds: [], dataset: a.dataset });
      inserted++;
    }
    const starts = a.bars.map((b) => b.start);
    const [d] = await ctx.db.find(datasets, { name: a.dataset }, { limit: 1 });
    const from = Math.min(...starts, d?.from ?? Infinity);
    const to = Math.max(...starts, d?.to ?? -Infinity);
    const row = { name: a.dataset, instrumentKey: a.instrumentKey, interval: a.interval, from, to, count: (d?.count ?? 0) + inserted, provider: a.provider, endpoint: a.endpoint, importedAt: Date.now(), importedBy: actorOf(ctx).id };
    if (d) await ctx.db.replace(datasets, d.id, row);
    else await ctx.db.insert(datasets, row);
    await bump(ctx, "bars.imported", inserted);
    return { inserted, skipped };
  },
});

// ---- Reads ---------------------------------------------------------------------------------------------------

export const listProviders = app.query({
  access: "trading.read",
  returns: s.array(s.doc(providers)),
  capability: { name: "market.providers", description: "Market-data and execution providers, what each can actually do, and their health." },
  handler: (ctx) => ctx.db.find(providers, {}, { orderBy: [{ field: "name", direction: "asc" }] }),
});

export const listInstruments = app.query({
  access: "trading.read",
  args: { search: s.optional(s.string({ maxLength: 60 })), venue: s.optional(s.string()), assetClass: s.optional(s.enum(ASSET_CLASSES)), limit: s.optional(s.integer({ minimum: 1, maximum: 500 })) },
  returns: s.array(s.doc(instruments)),
  capability: { name: "market.instruments", description: "Search the instrument directory: symbol, venue, asset class, precision, session, settlement." },
  handler: async (ctx, { search, venue, assetClass, limit }) => {
    const where = { ...(venue ? { venue } : {}), ...(assetClass ? { assetClass } : {}) };
    if (search?.trim()) return ctx.db.search(instruments, { text: search.trim(), where, limit: Math.min(limit ?? 100, 100) });
    return ctx.db.find(instruments, where, { orderBy: [{ field: "key", direction: "asc" }], limit: limit ?? 200 });
  },
});

export const listQuotes = app.query({
  access: "trading.read",
  returns: s.object({ staleAfterMs: s.integer(), quotes: s.array(s.doc(quotes)) }),
  capability: { name: "market.quotes", description: "The latest quote per instrument with venue and receipt times. A quote older than staleAfterMs is stale: never current." },
  handler: async (ctx) => ({ staleAfterMs: STALE_AFTER_MS, quotes: await ctx.db.find(quotes, {}, { orderBy: [{ field: "instrumentKey", direction: "asc" }] }) }),
});

export const listBars = app.query({
  access: "trading.read",
  args: { instrumentKey: s.string(), interval: s.optional(s.integer()), limit: s.optional(s.integer({ minimum: 1, maximum: 1000 })) },
  returns: s.array(s.doc(bars)),
  capability: { name: "market.bars", description: "Bars of an instrument, oldest first (live bars built from trades, or imported history)." },
  handler: async (ctx, { instrumentKey, interval, limit }) => {
    const page = await ctx.db.query(bars, { where: [{ field: "instrumentKey", eq: instrumentKey }, { field: "interval", eq: interval ?? BAR_MS }], orderBy: [{ field: "start", direction: "desc" }], limit: limit ?? 240 });
    return page.records.reverse();
  },
});

export const listObservations = app.query({
  access: "trading.read",
  args: { instrumentKey: s.string(), limit: s.optional(s.integer({ minimum: 1, maximum: 200 })) },
  returns: s.array(s.doc(observations)),
  capability: { name: "market.observations", description: "Persisted observations of an instrument, newest first, with the provider's raw payload and quality." },
  handler: async (ctx, { instrumentKey, limit }) => (await ctx.db.query(observations, { where: [{ field: "instrumentKey", eq: instrumentKey }], orderBy: [{ field: "eventTime", direction: "desc" }], limit: limit ?? 50 })).records,
});

export const getObservation = app.query({
  access: "trading.read",
  args: { id: s.string() },
  returns: s.nullable(s.doc(observations)),
  capability: { name: "market.observation", description: "One persisted observation by id (cited by decisions, fills and recommendations)." },
  handler: async (ctx, { id }) => (await ctx.db.get(observations, id)) ?? null,
});

export const listStreams = app.query({
  access: "trading.read",
  returns: s.array(s.doc(streams)),
  capability: { name: "market.streams", description: "Each subscribed stream: events, duplicates dropped, sequence gaps, out-of-order events, last event time." },
  handler: (ctx) => ctx.db.find(streams, {}),
});

export const listDatasets = app.query({
  access: "trading.read",
  returns: s.array(s.doc(datasets)),
  capability: { name: "market.datasets", description: "Historical bar imports and their provenance." },
  handler: (ctx) => ctx.db.find(datasets, {}, { orderBy: [{ field: "importedAt", direction: "desc" }] }),
});

/** Accounts touched by ingest are revalued there; this is for a person who wants a fresh valuation now. */
export const revalueAll = app.mutation({
  access: "accounts.write",
  returns: s.integer(),
  handler: async (ctx) => {
    const all = await ctx.db.find(accounts, {});
    await revalue(ctx, all.map((a) => a.id), Date.now(), false);
    return all.length;
  },
});
