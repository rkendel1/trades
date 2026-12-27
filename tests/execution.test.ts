/**
 * External execution through the real executor and the real app, against an in-memory venue that implements the
 * documented Alpaca endpoints the adapter uses. This proves the protocol (durable intent, idempotent submission,
 * reconciliation, partial fills, halts, live gating). It does NOT prove Alpaca's servers behave as documented:
 * that needs a run with real paper keys.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createTestApp } from "@feltdb/feltkit/testing";
import { api } from "../feltkit/_generated/api.js";
import { AlpacaAdapter } from "../gateway/adapters/alpaca.js";
import { executeOnce, syncAccounts } from "../gateway/executor.js";
import { setLogWriter } from "../gateway/log.js";
import { agentOf, gatewayOf } from "./helpers.js";

setLogWriter(() => {});
const KEY = "alpaca:BTC/USD";

function fakeAlpaca() {
  const orders = new Map<string, Record<string, any>>();
  const state = { networkFailAfterRecord: false, networkFailBeforeRecord: false, refuseNext: 0 as 0 | 403, account: { status: "ACTIVE", cash: "10000", equity: "10000", buying_power: "10000", currency: "USD", trading_blocked: false, account_blocked: false } };
  const reply = (status: number, body: unknown) => new Response(body === null ? null : JSON.stringify(body), { status });
  const f = (async (url: string, init?: RequestInit) => {
    const u = new URL(url);
    const method = init?.method ?? "GET";
    if (method === "POST" && u.pathname === "/v2/orders") {
      if (state.networkFailBeforeRecord) {
        state.networkFailBeforeRecord = false;
        throw new TypeError("fetch failed");
      }
      const b = JSON.parse(String(init!.body));
      if (state.refuseNext) {
        const s = state.refuseNext;
        state.refuseNext = 0;
        return reply(s, { message: "insufficient buying power" });
      }
      if (orders.has(b.client_order_id)) return reply(422, { message: "client_order_id must be unique" });
      const o = { id: `v-${orders.size + 1}`, client_order_id: b.client_order_id, status: "accepted", filled_qty: "0", filled_avg_price: null, qty: b.qty, symbol: b.symbol, side: b.side, type: b.type };
      orders.set(b.client_order_id, o);
      if (state.networkFailAfterRecord) {
        state.networkFailAfterRecord = false;
        throw new TypeError("fetch failed"); // the venue has it; the answer was lost
      }
      return reply(200, o);
    }
    if (method === "GET" && u.pathname === "/v2/orders:by_client_order_id") {
      const o = orders.get(u.searchParams.get("client_order_id")!);
      return o ? reply(200, o) : reply(404, { message: "order not found" });
    }
    if (method === "DELETE" && u.pathname.startsWith("/v2/orders/")) {
      const o = [...orders.values()].find((x) => x.id === decodeURIComponent(u.pathname.slice(11)));
      if (!o) return reply(404, { message: "not found" });
      o.status = "canceled";
      return reply(204, null);
    }
    if (u.pathname === "/v2/account") return reply(200, state.account);
    if (u.pathname === "/v2/positions") return reply(200, []);
    return reply(404, { message: `unhandled ${method} ${u.pathname}` });
  }) as typeof fetch;
  return { venue: new AlpacaAdapter({ keyId: "test-key", secret: "test-secret", live: false, fetch: f }), orders, state };
}

async function market(t: import("@feltdb/feltkit/testing").TestApp) {
  const gw = gatewayOf(t);
  await gw.mutation(api.market.upsertInstruments, { instruments: [{ key: KEY, venue: "alpaca", symbol: "BTC/USD", assetClass: "crypto", base: "BTC", quote: "USD", priceIncrement: 0.01, sizeIncrement: 1e-9, minSize: 1e-9, minNotional: 1, session: "24x7", contractSize: 1, settlement: "T+0", shortable: false, status: "online", provider: "alpaca", raw: "{}" }] });
  const now = Date.now();
  await gw.mutation(api.market.ingest, { gateway: "t", events: [{ kind: "quote", provider: "alpaca", instrumentKey: KEY, stream: "quotes", eventTime: now - 100, receivedAt: now - 50, quote: { bid: 50_000, ask: 50_001, bidSize: 1, askSize: 1 }, raw: "{}" }] });
  return gw;
}

const buy = (qty = 0.01) => ({ instrumentId: KEY, side: "buy" as const, qty, type: "market" as const, reason: "test" });

test("a paper order is sent once, filled in parts, recorded once per fill, and survives a restart", async () => {
  const t = await createTestApp();
  const fake = fakeAlpaca();
  try {
    const gw = await market(t);
    const ada = t.as("ada");
    const accountId = await ada.mutation(api.portfolio.createAccount, { name: "Alpaca paper", mode: "paper", venue: "alpaca", execution: "alpaca", startingCash: 10_000 });
    const r = await ada.mutation(api.orders.submit, { accountId, intent: buy(), clientKey: "k1" });
    assert.ok(r.approved, r.reasons.join("; "));
    assert.equal((await ada.query(api.orders.listOrders, { accountId }))[0].status, "authorized", "nothing is sent by the app itself");

    await executeOnce(gw, fake.venue);
    let [o] = await ada.query(api.orders.listOrders, { accountId });
    assert.equal(o.status, "open");
    assert.equal(o.venueOrderId, "v-1");
    assert.equal(o.filledQty, 0, "a successful request is not a fill");

    Object.assign(fake.orders.get(o.clientOrderId)!, { status: "partially_filled", filled_qty: "0.006", filled_avg_price: "50000" });
    await executeOnce(gw, fake.venue);
    await executeOnce(gw, fake.venue); // nothing new at the venue: nothing new here
    [o] = await ada.query(api.orders.listOrders, { accountId });
    assert.equal(o.status, "partially_filled");
    assert.equal((await ada.query(api.orders.listFills, { accountId })).length, 1);

    Object.assign(fake.orders.get(o.clientOrderId)!, { status: "filled", filled_qty: "0.01", filled_avg_price: "50010" });
    await t.restart();
    const gw2 = gatewayOf(t);
    await executeOnce(gw2, fake.venue);
    await executeOnce(gw2, fake.venue);
    const fills = await t.as("ada").query(api.orders.listFills, { accountId });
    assert.equal(fills.length, 2);
    const second = fills.find((f) => Math.abs(f.qty - 0.004) < 1e-12)!;
    assert.ok(Math.abs(second.price - 50_025) < 1e-6, `increment priced from the cumulative average: ${second.price}`);
    [o] = await t.as("ada").query(api.orders.listOrders, { accountId });
    assert.equal(o.status, "filled");
    assert.ok(Math.abs(o.avgFillPrice - 50_010) < 1e-6);
    assert.equal(fake.orders.size, 1, "sent exactly once");
    const [pos] = await t.as("ada").query(api.portfolio.listPositions, { accountId });
    assert.ok(Math.abs(pos.qty - 0.01) < 1e-12);

    // A fill reported twice is recorded once.
    const again = await gw2.mutation(api.execution.report, { orderId: o.id, event: "fill", fill: { venueFillId: `v-1:0.01`, qty: 0.004, price: 50_025, fee: 0, time: Date.now() }, detail: "replayed" });
    assert.equal(again.accepted, false);
    // A transition the state machine does not allow is refused and recorded.
    const bad = await gw2.mutation(api.execution.report, { orderId: o.id, event: "accepted", detail: "late ack" });
    assert.equal(bad.accepted, false);
  } finally {
    await t.close();
  }
});

test("halting stops orders that were authorized but not yet sent", async () => {
  const t = await createTestApp();
  const fake = fakeAlpaca();
  try {
    const gw = await market(t);
    const ada = t.as("ada");
    const accountId = await ada.mutation(api.portfolio.createAccount, { name: "Alpaca paper", mode: "paper", venue: "alpaca", execution: "alpaca", startingCash: 10_000 });
    const { orderId } = await ada.mutation(api.orders.submit, { accountId, intent: buy(), clientKey: "k1" });
    await ada.mutation(api.orders.halt, { reason: "test" });
    const work = await gw.query(api.execution.pending, { execution: "alpaca" });
    assert.equal(work.toSubmit.length, 0);
    await executeOnce(gw, fake.venue);
    assert.equal(fake.orders.size, 0, "nothing reached the venue");
    // A gateway that read its work before the halt is refused at the durable-intent step.
    const late = await gw.mutation(api.execution.report, { orderId: orderId!, event: "submitting", detail: "racing the halt" });
    assert.equal(late.accepted, false);
    assert.match((late as { reason?: string }).reason ?? "", /halted/);
  } finally {
    await t.close();
  }
});

test("a lost answer is unknown, then settled by the venue's record: never sent twice", async () => {
  const t = await createTestApp();
  const fake = fakeAlpaca();
  try {
    const gw = await market(t);
    const ada = t.as("ada");
    const accountId = await ada.mutation(api.portfolio.createAccount, { name: "Alpaca paper", mode: "paper", venue: "alpaca", execution: "alpaca", startingCash: 10_000 });

    fake.state.networkFailAfterRecord = true;
    await ada.mutation(api.orders.submit, { accountId, intent: buy(), clientKey: "lost-answer" });
    await executeOnce(gw, fake.venue);
    assert.equal((await ada.query(api.orders.listOrders, { accountId }))[0].status, "unknown", "never read as success");
    await executeOnce(gw, fake.venue);
    assert.equal((await ada.query(api.orders.listOrders, { accountId }))[0].status, "open", "the venue had it");
    assert.equal(fake.orders.size, 1);

    fake.state.networkFailBeforeRecord = true;
    const { orderId } = await ada.mutation(api.orders.submit, { accountId, intent: buy(0.002), clientKey: "never-arrived" });
    await executeOnce(gw, fake.venue);
    await executeOnce(gw, fake.venue);
    const never = (await ada.query(api.orders.listOrders, { accountId })).find((x) => x.id === orderId)!;
    assert.equal(never.status, "rejected", "the venue has no record of it: declared not sent, not resent");
    assert.equal(fake.orders.size, 1);

    fake.state.refuseNext = 403;
    const refused = await ada.mutation(api.orders.submit, { accountId, intent: buy(0.003), clientKey: "refused" });
    await executeOnce(gw, fake.venue);
    const r = (await ada.query(api.orders.listOrders, { accountId })).find((x) => x.id === refused.orderId)!;
    assert.equal(r.status, "rejected");
    assert.match(r.history.at(-1)!.detail, /HTTP 403/);
  } finally {
    await t.close();
  }
});

test("cancelling a venue order waits for the venue to confirm", async () => {
  const t = await createTestApp();
  const fake = fakeAlpaca();
  try {
    const gw = await market(t);
    const ada = t.as("ada");
    const accountId = await ada.mutation(api.portfolio.createAccount, { name: "Alpaca paper", mode: "paper", venue: "alpaca", execution: "alpaca", startingCash: 10_000 });
    const { orderId } = await ada.mutation(api.orders.submit, { accountId, intent: buy(), clientKey: "c1" });
    await executeOnce(gw, fake.venue);
    assert.equal(await ada.mutation(api.orders.cancel, { orderId: orderId!, reason: "test" }), "cancel_requested");
    await executeOnce(gw, fake.venue);
    assert.equal((await ada.query(api.orders.listOrders, { accountId }))[0].status, "cancelled");
  } finally {
    await t.close();
  }
});

test("live trading is a separate authority: no agent, no restart and no default can turn it on", async () => {
  const t = await createTestApp();
  try {
    const gw = await market(t);
    const ada = t.as("ada"); // trader + owner
    const agent = agentOf(t);
    const lin = t.as("lin"); // trader only

    await assert.rejects(lin.mutation(api.portfolio.createAccount, { name: "Live", mode: "live", venue: "alpaca", execution: "alpaca", startingCash: 0 }), { code: "FORBIDDEN" });
    const live = await ada.mutation(api.portfolio.createAccount, { name: "Live", mode: "live", venue: "alpaca", execution: "alpaca", startingCash: 0 });
    const paper = await ada.mutation(api.portfolio.createAccount, { name: "Paper", mode: "paper", venue: "alpaca", execution: "alpaca", startingCash: 10_000 });

    await assert.rejects(agent.mutation(api.orders.submit, { accountId: live, intent: buy(), clientKey: "a" }), { code: "FORBIDDEN" });
    assert.ok((await agent.mutation(api.orders.submit, { accountId: paper, intent: buy(), clientKey: "a" })).approved, "an agent may propose on paper");
    const unauth = await ada.mutation(api.orders.submit, { accountId: live, intent: buy(), clientKey: "b" });
    assert.equal(unauth.approved, false);
    assert.ok(unauth.reasons.some((r) => r.includes("no current live authorization")));

    await assert.rejects(agent.mutation(api.portfolio.authorizeLive, { accountId: live, confirmation: "LIVE Live", hours: 1 }), { code: "FORBIDDEN" });
    await assert.rejects(ada.mutation(api.portfolio.authorizeLive, { accountId: live, confirmation: "LIVE Live", hours: 1 }), /not verified/);
    const snapshot = { cash: 1000, equity: 1000, currency: "USD", positions: [], raw: "{}" };
    await gw.mutation(api.execution.sync, { accountId: live, connection: { provider: "alpaca", canTrade: true, canWithdraw: true, detail: "test" }, snapshot });
    await assert.rejects(ada.mutation(api.portfolio.authorizeLive, { accountId: live, confirmation: "LIVE Live", hours: 1 }), /can withdraw/);
    await gw.mutation(api.execution.sync, { accountId: live, connection: { provider: "alpaca", canTrade: true, canWithdraw: false, detail: "test" }, snapshot });
    await assert.rejects(ada.mutation(api.portfolio.authorizeLive, { accountId: live, confirmation: "yes", hours: 1 }), { code: "INVALID_ARGUMENT" });
    await ada.mutation(api.portfolio.authorizeLive, { accountId: live, confirmation: "LIVE Live", hours: 1 });

    const ok = await ada.mutation(api.orders.submit, { accountId: live, intent: buy(0.001), clientKey: "c" });
    assert.ok(ok.approved, ok.reasons.join("; "));
    await t.restart();
    const [after] = (await t.as("ada").query(api.portfolio.listAccounts)).filter((a) => a.id === paper);
    assert.equal(after.mode, "paper", "a restart changes no mode");
    assert.equal((await gatewayOf(t).query(api.execution.pending, { execution: "alpaca" })).toSubmit.filter((o) => o.accountId === live).length, 1);

    await t.as("lin").mutation(api.portfolio.revokeLive, { accountId: live, reason: "test" });
    assert.equal((await gatewayOf(t).query(api.execution.pending, { execution: "alpaca" })).toSubmit.filter((o) => o.accountId === live).length, 0, "revoked: nothing for this account is sent");
    const refused = await gatewayOf(t).mutation(api.execution.report, { orderId: ok.orderId!, event: "submitting", detail: "x" });
    assert.equal(refused.accepted, false);

    // A paper key never reconciles a live account.
    const fake = fakeAlpaca();
    await syncAccounts(gatewayOf(t), fake.venue);
    const [liveAfter] = (await t.as("ada").query(api.portfolio.listAccounts)).filter((a) => a.id === live);
    assert.equal(liveAfter.cash, 1000);
  } finally {
    await t.close();
  }
});
