/**
 * External execution: takes authorized orders from the application and works them on a venue, following the
 * protocol in feltkit/execution.ts. A request that returned is never taken as a fill: fills come only from the
 * venue's own order state.
 */
import { api } from "../feltkit/_generated/api.js";
import { AlpacaError, type AlpacaAdapter, type VenueOrder } from "./adapters/alpaca.js";
import { log } from "./log.js";

type Client = { query: (fn: any, args?: any) => Promise<any>; mutation: (fn: any, args?: any) => Promise<any> };
type Work = { id: string; accountId: string; symbol: string; side: string; type: string; qty: number; filledQty: number; avgFillPrice?: number; limitPrice?: number; stopPrice?: number; clientOrderId: string; venueOrderId?: string; status: string; mode: string };

const report = (client: Client, args: Record<string, unknown>) => client.mutation(api.execution.report, args);

/** Bring the app's record of one order in line with the venue's. */
export async function reconcile(client: Client, o: Work, v: VenueOrder) {
  const filled = Number(v.filled_qty || 0);
  if (filled > o.filledQty + 1e-12) {
    // Price of the new increment from the venue's cumulative average and ours: (avg × filled − ourAvg × ours) / delta.
    const avg = Number(v.filled_avg_price ?? 0);
    const delta = filled - o.filledQty;
    const incremental = (avg * filled - (o.avgFillPrice ?? 0) * o.filledQty) / delta;
    const price = Number.isFinite(incremental) && incremental > 0 ? incremental : avg;
    await report(client, { orderId: o.id, event: "fill", venueOrderId: v.id, venueStatus: v.status, fill: { venueFillId: `${v.id}:${filled}`, qty: delta, price, fee: 0, time: Date.now() }, detail: `venue reports ${filled} filled at an average ${avg}`, raw: JSON.stringify(v).slice(0, 4000) });
  }
  const map: Record<string, string | undefined> = { new: "accepted", accepted: "accepted", pending_new: "accepted", partially_filled: "accepted", accepted_for_bidding: "accepted", canceled: "cancelled", expired: "expired", rejected: "rejected", done_for_day: "expired" };
  const event = map[v.status];
  if (event && !(event === "accepted" && (o.status === "open" || o.status === "partially_filled"))) {
    await report(client, { orderId: o.id, event, venueOrderId: v.id, venueStatus: v.status, detail: `venue status ${v.status}` });
  } else if (v.status !== "filled") {
    await report(client, { orderId: o.id, event: "reconciled", venueOrderId: v.id, venueStatus: v.status, detail: "checked against the venue" });
  }
}

export async function executeOnce(client: Client, venue: AlpacaAdapter) {
  const work = (await client.query(api.execution.pending, { execution: "alpaca" })) as { halted: boolean; toSubmit: Work[]; toCancel: Work[]; toReconcile: Work[] };

  for (const o of work.toSubmit) {
    // Durable intent first: if trading was halted meanwhile, the app refuses and nothing is sent.
    const ok = await report(client, { orderId: o.id, event: "submitting", detail: `sending to Alpaca ${venue.environment}` });
    if (!ok.accepted) {
      log("warn", "execution.not_sent", { order: o.id, reason: ok.reason });
      continue;
    }
    try {
      const v = await venue.submit({ symbol: o.symbol, side: o.side, type: o.type, qty: o.qty, limitPrice: o.limitPrice, stopPrice: o.stopPrice, clientOrderId: o.clientOrderId });
      log("info", "execution.submitted", { order: o.id, venueOrder: v.id, status: v.status });
      await reconcile(client, { ...o, status: "submitting" }, v);
    } catch (e) {
      if (e instanceof AlpacaError && e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 429) {
        await report(client, { orderId: o.id, event: "rejected", detail: `Alpaca refused it: HTTP ${e.status} ${e.body.slice(0, 300)}` });
      } else {
        // The request may or may not have reached the venue: unknown, settled by reconciliation (by client id).
        await report(client, { orderId: o.id, event: "unknown", detail: `outcome unknown: ${(e as Error).message}` });
      }
    }
  }

  for (const o of work.toCancel) {
    try {
      const v = o.venueOrderId ? null : await venue.byClientOrderId(o.clientOrderId);
      const id = o.venueOrderId ?? v?.id;
      if (!id) {
        await report(client, { orderId: o.id, event: "cancelled", detail: "the venue never received it" });
        continue;
      }
      await venue.cancel(id);
      const after = await venue.byClientOrderId(o.clientOrderId);
      if (after) await reconcile(client, o, after);
    } catch (e) {
      log("error", "execution.cancel_failed", { order: o.id, error: (e as Error).message });
    }
  }

  for (const o of work.toReconcile) {
    try {
      const v = await venue.byClientOrderId(o.clientOrderId);
      if (!v) {
        // Only an order the venue has never seen may be declared not sent.
        if (o.status === "submitting" || o.status === "unknown") await report(client, { orderId: o.id, event: "rejected", detail: "the venue has no order with this client id: it was never received" });
        continue;
      }
      await reconcile(client, o, v);
    } catch (e) {
      log("error", "execution.reconcile_failed", { order: o.id, error: (e as Error).message });
    }
  }
  return { submitted: work.toSubmit.length, cancelled: work.toCancel.length, reconciled: work.toReconcile.length, halted: work.halted };
}

export async function syncAccounts(client: Client, venue: AlpacaAdapter) {
  const work = (await client.query(api.execution.pending, { execution: "alpaca" })) as { accounts: Array<{ id: string; name: string; mode: string }> };
  if (!work.accounts.length) return;
  const snap = await venue.snapshot();
  for (const a of work.accounts) {
    if ((a.mode === "live") !== (venue.environment === "live")) continue; // a paper key never syncs a live account, and the reverse
    const r = await client.mutation(api.execution.sync, { accountId: a.id, ...snap });
    if (r.discrepancies.length) log("warn", "reconcile.discrepancy", { account: a.id, discrepancies: r.discrepancies });
  }
}
