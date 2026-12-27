/** Helpers shared by function modules. Not loaded as functions (the leading underscore). */
import { fail } from "@feltdb/feltkit";
import type { MutationCtx, QueryCtx } from "@feltdb/feltkit";
import { DEFAULT_LIMITS, type RiskLimits } from "../shared/risk.js";
import type { Instrument } from "../shared/types.js";
import { accounts, controls, instruments, policies, trail, usage } from "./app.js";

export type Doc<T> = T & { id: string; __version: number };
type InstrumentDoc = Awaited<ReturnType<typeof getInstrument>>;

export function actorOf(ctx: QueryCtx | MutationCtx): { id: string; type: string } {
  const p = ctx.auth.principal;
  return p ? { id: p.id, type: p.type } : { id: "anonymous", type: "anonymous" };
}

/** UTC day key, without locale formatting (the artifact has none). */
export const dayKey = (t: number) => new Date(t).toISOString().slice(0, 10);
export const utcDay = (t: number) => Math.floor(t / 86_400_000);

export async function bump(ctx: MutationCtx, metric: string, n = 1, t = Date.now()) {
  if (n === 0) return;
  const day = dayKey(t);
  const [row] = await ctx.db.find(usage, { day, metric }, { limit: 1 });
  if (row) await ctx.db.patch(usage, row.id, { count: row.count + n });
  else await ctx.db.insert(usage, { day, metric, count: n });
}

export async function readControls(ctx: QueryCtx | MutationCtx) {
  const [c] = await ctx.db.find(controls, { key: "global" }, { limit: 1 });
  return c ?? null;
}

export async function ensureControls(ctx: MutationCtx) {
  const c = await readControls(ctx);
  if (c) return c;
  const id = await ctx.db.insert(controls, { key: "global", tradingHalted: false, updatedAt: Date.now() });
  return (await ctx.db.get(controls, id))!;
}

export async function limitsFor(ctx: QueryCtx | MutationCtx, accountId: string): Promise<RiskLimits> {
  const [p] = await ctx.db.find(policies, { accountId }, { limit: 1 });
  return { ...DEFAULT_LIMITS, ...((p?.limits ?? {}) as Partial<RiskLimits>) };
}

export async function getInstrument(ctx: QueryCtx | MutationCtx, key: string) {
  const [i] = await ctx.db.find(instruments, { key }, { limit: 1 });
  return i ?? null;
}

export async function requireInstrument(ctx: QueryCtx | MutationCtx, key: string) {
  const i = await getInstrument(ctx, key);
  if (!i) fail("NOT_FOUND", `No instrument ${key}. The gateway registers instruments when it discovers them.`);
  return i;
}

export function toInstrument(i: NonNullable<InstrumentDoc>): Instrument {
  return {
    id: i.key,
    venue: i.venue,
    symbol: i.symbol,
    assetClass: i.assetClass,
    base: i.base,
    quote: i.quote,
    priceIncrement: i.priceIncrement,
    sizeIncrement: i.sizeIncrement,
    minSize: i.minSize,
    minNotional: i.minNotional,
    session: i.session,
    contractSize: i.contractSize,
    settlement: i.settlement,
    expiry: i.expiry,
    shortable: i.shortable,
    status: i.status,
  };
}

export async function requireAccount(ctx: QueryCtx | MutationCtx, id: string) {
  const a = await ctx.db.get(accounts, id);
  if (!a) fail("NOT_FOUND", `No account ${id}`);
  return a;
}

type Subject = "chain" | "account" | "strategy" | "system" | "market" | "recommendation";

/**
 * Record one event in the evidence trail. `data` carries the event's relations: instrument, venue, strategy,
 * account, correlation (the chain) and causation (the record that caused it).
 */
export function record(ctx: MutationCtx, subject: Subject, id: string, type: string, data: Record<string, unknown>) {
  return trail.record(ctx, { subject, id, type, data: { v: 1, ...data } });
}

/** Is this caller a person (not an agent, a service, an API key or the gateway)? */
export const isPerson = (ctx: QueryCtx | MutationCtx) => ctx.auth.principal?.type === "user";
