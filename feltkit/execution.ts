/**
 * The gateway's side of external execution (venues outside this application, such as Alpaca paper).
 *
 * Protocol, per order:
 *   1. `execution.pending` lists authorized orders. Nothing is listed while trading is halted, and nothing for a
 *      live account without a current authorization.
 *   2. The gateway reports `submitting` BEFORE it sends (refused if trading was halted meanwhile), then sends
 *      with the order's clientOrderId, which the venue keeps unique.
 *   3. It reports what the venue said: `accepted`, `rejected`, each `fill` (by venue fill id: a fill reported twice
 *      is recorded once), `cancelled`, `expired`. A lost answer is `unknown`, never success.
 *   4. On restart it reconciles every order in `submitting`/`open`/`partially_filled`/`unknown` against the venue
 *      by clientOrderId, so a submission is never doubled and a fill is never missed.
 */
import { fail, s } from "@feltdb/feltkit";
import { accounts, app, instruments, OPEN_STATUS, orders, positions } from "./app.js";
import { applyFill, setOrderStatus } from "./_pipeline.js";
import { readControls, record } from "./_util.js";

type Status = (typeof OPEN_STATUS)[number] | "filled" | "cancelled" | "rejected" | "expired";

/** Which reports may move an order from which states. Anything else is refused and recorded. */
const TRANSITIONS: Record<string, readonly Status[]> = {
  submitting: ["authorized"],
  accepted: ["submitting", "unknown", "open"],
  rejected: ["submitting", "unknown", "open", "authorized"],
  fill: ["submitting", "open", "partially_filled", "cancel_requested", "unknown"],
  cancelled: ["open", "partially_filled", "cancel_requested", "unknown", "submitting"],
  expired: ["open", "partially_filled", "cancel_requested", "unknown"],
  unknown: ["submitting", "open", "partially_filled", "cancel_requested"],
  reconciled: ["submitting", "open", "partially_filled", "cancel_requested", "unknown"],
};

const Work = s.object({
  id: s.string(),
  accountId: s.string(),
  mode: s.string(),
  execution: s.string(),
  symbol: s.string(),
  instrumentKey: s.string(),
  side: s.string(),
  type: s.string(),
  qty: s.number(),
  filledQty: s.number(),
  avgFillPrice: s.number(),
  limitPrice: s.optional(s.number()),
  stopPrice: s.optional(s.number()),
  clientOrderId: s.string(),
  venueOrderId: s.optional(s.string()),
  status: s.string(),
  expiresAt: s.optional(s.number()),
});

export const pending = app.query({
  access: "execution.read",
  args: { execution: s.enum(["alpaca"]) },
  returns: s.object({ halted: s.boolean(), toSubmit: s.array(Work), toCancel: s.array(Work), toReconcile: s.array(Work), accounts: s.array(s.object({ id: s.string(), name: s.string(), mode: s.string() })) }),
  capability: { name: "execution.pending", description: "Gateway only: orders to submit, cancel and reconcile on an external venue." },
  handler: async (ctx, { execution }) => {
    const c = await readControls(ctx);
    const halted = c?.tradingHalted ?? false;
    const now = Date.now();
    const accs = (await ctx.db.find(accounts, { execution })).filter((a) => a.mode !== "simulation");
    const tradeable = new Set(accs.filter((a) => a.mode === "paper" || (a.mode === "live" && a.liveAuthorization && a.liveAuthorization.until > now)).map((a) => a.id));
    const rows = (await ctx.db.query(orders, { where: [{ field: "execution", eq: execution }, { field: "status", in: [...OPEN_STATUS] }], limit: 1000 })).records;
    const symbols = new Map<string, string>();
    const work = async (o: (typeof rows)[number]) => {
      if (!symbols.has(o.instrumentKey)) symbols.set(o.instrumentKey, (await ctx.db.find(instruments, { key: o.instrumentKey }, { limit: 1 }))[0]?.symbol ?? o.instrumentKey);
      return { id: o.id, accountId: o.accountId, mode: o.mode, execution: o.execution, symbol: symbols.get(o.instrumentKey)!, instrumentKey: o.instrumentKey, side: o.side, type: o.type, qty: o.qty, filledQty: o.filledQty, avgFillPrice: o.avgFillPrice, ...(o.limitPrice !== undefined ? { limitPrice: o.limitPrice } : {}), ...(o.stopPrice !== undefined ? { stopPrice: o.stopPrice } : {}), clientOrderId: o.clientOrderId, ...(o.venueOrderId ? { venueOrderId: o.venueOrderId } : {}), status: o.status, ...(o.expiresAt ? { expiresAt: o.expiresAt } : {}) };
    };
    const toSubmit = halted ? [] : await Promise.all(rows.filter((o) => o.status === "authorized" && tradeable.has(o.accountId)).map(work));
    return {
      halted,
      toSubmit,
      toCancel: await Promise.all(rows.filter((o) => o.status === "cancel_requested").map(work)),
      toReconcile: await Promise.all(rows.filter((o) => ["submitting", "open", "partially_filled", "unknown"].includes(o.status)).map(work)),
      accounts: accs.map((a) => ({ id: a.id, name: a.name, mode: a.mode })),
    };
  },
});

export const report = app.mutation({
  access: "execution.report",
  args: {
    orderId: s.string(),
    event: s.enum(["submitting", "accepted", "rejected", "fill", "cancelled", "expired", "unknown", "reconciled"]),
    venueOrderId: s.optional(s.string({ maxLength: 120 })),
    venueStatus: s.optional(s.string({ maxLength: 60 })),
    fill: s.optional(s.object({ venueFillId: s.string({ minLength: 1, maxLength: 160 }), qty: s.number({ minimum: 0 }), price: s.number({ minimum: 0 }), fee: s.number({ minimum: 0 }), time: s.number(), liquidity: s.optional(s.enum(["maker", "taker"])) })),
    detail: s.string({ maxLength: 1000 }),
    raw: s.optional(s.string({ maxLength: 4000 })),
  },
  returns: s.object({ accepted: s.boolean(), status: s.string(), reason: s.optional(s.string()) }),
  capability: { name: "execution.report", description: "Gateway only: report what a venue said about an order. Transitions follow a fixed state machine; a refused report is recorded." },
  handler: async (ctx, a) => {
    const o = await ctx.db.get(orders, a.orderId);
    if (!o) fail("NOT_FOUND", "No such order.");
    const now = Date.now();
    const refuse = async (reason: string) => {
      await record(ctx, "chain", o.proposalId, "execution.report.refused", { order: o.id, event: a.event, status: o.status, reason, causation: o.id });
      return { accepted: false, status: o.status, reason };
    };
    if (!TRANSITIONS[a.event].includes(o.status as Status)) return refuse(`${a.event} is not allowed from ${o.status}`);
    const extra = a.venueOrderId ? { venueOrderId: a.venueOrderId } : {};
    const detail = `${a.detail}${a.venueStatus ? ` (venue: ${a.venueStatus})` : ""}`;
    switch (a.event) {
      case "submitting": {
        const c = await readControls(ctx);
        if (c?.tradingHalted) return refuse("trading is halted: do not send");
        const account = (await ctx.db.get(accounts, o.accountId))!;
        if (account.mode === "live" && !(account.liveAuthorization && account.liveAuthorization.until > now)) return refuse("the live authorization has ended: do not send");
        await setOrderStatus(ctx, o, "submitting", "gateway", detail, now, extra);
        return { accepted: true, status: "submitting" };
      }
      case "accepted":
        await setOrderStatus(ctx, o, o.filledQty > 0 ? "partially_filled" : "open", "venue", detail, now, extra);
        return { accepted: true, status: o.filledQty > 0 ? "partially_filled" : "open" };
      case "rejected":
      case "cancelled":
      case "expired":
      case "unknown":
        await setOrderStatus(ctx, o, a.event, a.event === "unknown" ? "gateway" : "venue", detail, now, extra);
        return { accepted: true, status: a.event };
      case "fill": {
        if (!a.fill) fail("INVALID_ARGUMENT", "A fill report needs the fill.");
        if (Object.keys(extra).length) await ctx.db.patch(orders, o.id, extra);
        const applied = await applyFill(ctx, { ...o, ...extra }, { instrumentId: o.instrumentKey, side: o.side, qty: a.fill.qty, price: a.fill.price, fee: a.fill.fee, time: a.fill.time, liquidity: a.fill.liquidity ?? "taker" }, { source: "venue", fillKey: `${o.execution}:${a.fill.venueFillId}`, raw: a.raw, now });
        const after = (await ctx.db.get(orders, o.id))!;
        return { accepted: applied, status: after.status, ...(applied ? {} : { reason: "this fill was already recorded" }) };
      }
      case "reconciled":
        await ctx.db.patch(orders, o.id, { ...extra, updatedAt: now });
        await record(ctx, "chain", o.proposalId, "order.reconciled", { order: o.id, venueStatus: a.venueStatus ?? "", detail: a.detail, causation: o.id });
        return { accepted: true, status: o.status };
    }
  },
});

export const sync = app.mutation({
  access: "execution.report",
  args: {
    accountId: s.string(),
    connection: s.object({ provider: s.string(), canTrade: s.boolean(), canWithdraw: s.boolean(), detail: s.string({ maxLength: 500 }) }),
    snapshot: s.object({ cash: s.number(), equity: s.number(), currency: s.string(), positions: s.array(s.object({ instrumentKey: s.string(), qty: s.number(), avgPrice: s.number() }), { maxItems: 500 }), raw: s.string({ maxLength: 8000 }) }),
  },
  returns: s.object({ discrepancies: s.array(s.object({ instrumentKey: s.string(), ours: s.number(), venue: s.number() })) }),
  capability: { name: "execution.sync", description: "Gateway only: the venue's own view of an account (verified key permissions, cash, positions). The venue is authoritative for cash; position differences are recorded as discrepancies." },
  handler: async (ctx, { accountId, connection, snapshot }) => {
    const a = await ctx.db.get(accounts, accountId);
    if (!a) fail("NOT_FOUND", "No such account.");
    const now = Date.now();
    const ours = await ctx.db.find(positions, { accountId });
    const keys = new Set([...ours.map((p) => p.instrumentKey), ...snapshot.positions.map((p) => p.instrumentKey)]);
    const discrepancies = [];
    for (const k of keys) {
      const mine = ours.find((p) => p.instrumentKey === k)?.qty ?? 0;
      const theirs = snapshot.positions.find((p) => p.instrumentKey === k)?.qty ?? 0;
      if (Math.abs(mine - theirs) > 1e-9) discrepancies.push({ instrumentKey: k, ours: mine, venue: theirs });
    }
    const wasVerified = !!a.connection;
    await ctx.db.patch(accounts, a.id, { connection: { ...connection, verifiedAt: now }, venueSnapshot: { ...snapshot, at: now }, cash: snapshot.cash, ...(wasVerified ? {} : { startingCash: snapshot.equity, peakEquity: snapshot.equity, dayStartEquity: snapshot.equity }), equity: snapshot.equity, updatedAt: now });
    await record(ctx, "account", a.id, "account.reconciled", { account: a.id, provider: connection.provider, canTrade: connection.canTrade, canWithdraw: connection.canWithdraw, cash: snapshot.cash, equity: snapshot.equity, discrepancies, causation: null });
    return { discrepancies };
  },
});
