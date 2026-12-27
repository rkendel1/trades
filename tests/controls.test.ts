/** Risk and controls through the real application: every refusal is recorded with its reason. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createTestApp, type TestApp } from "@feltdb/feltkit/testing";
import { api } from "../feltkit/_generated/api.js";
import { agentOf, BTC, coinbaseInstrument, gatewayOf, quote, setupMarket, sleep } from "./helpers.js";

const buy = (qty: number, extra: Record<string, unknown> = {}) => ({ instrumentId: BTC, side: "buy" as const, qty, type: "market" as const, reason: "test", ...extra });
const sell = (qty: number, extra: Record<string, unknown> = {}) => ({ instrumentId: BTC, side: "sell" as const, qty, type: "market" as const, reason: "test", ...extra });

async function quoteNow(t: TestApp, bid: number, ask: number, size = 10) {
  return gatewayOf(t).mutation(api.market.ingest, { gateway: "t", events: [quote(BTC, Date.now(), bid, ask, size)] });
}

/** A filled long position on an internal paper account. */
async function longPosition(t: TestApp, accountId: string, qty: number) {
  await quoteNow(t, 50_000, 50_001);
  const r = await t.as("ada").mutation(api.orders.submit, { accountId, intent: buy(qty), clientKey: `open-${Math.random()}` });
  assert.ok(r.approved, r.reasons.join("; "));
  await sleep(300);
  await quoteNow(t, 50_000, 50_001);
}

test("stale data, duplicates and missing permissions are refused, each with its reason", async () => {
  const t = await createTestApp();
  try {
    const gw = await setupMarket(t);
    const ada = t.as("ada");
    const accountId = await ada.mutation(api.portfolio.createAccount, { name: "P", mode: "paper", venue: "coinbase", startingCash: 10_000 });
    await gw.mutation(api.market.ingest, { gateway: "t", events: [quote(BTC, Date.now() - 10_000, 50_000, 50_001)] });
    const stale = await ada.mutation(api.orders.submit, { accountId, intent: buy(0.01), clientKey: "s" });
    assert.equal(stale.approved, false);
    assert.ok(stale.reasons.some((r) => /quote is \d+ ms old/.test(r)), stale.reasons.join("; "));

    await quoteNow(t, 50_000, 50_001);
    assert.ok((await ada.mutation(api.orders.submit, { accountId, intent: buy(0.01), clientKey: "same" })).approved);
    const dup = await ada.mutation(api.orders.submit, { accountId, intent: buy(0.01), clientKey: "same" });
    assert.equal(dup.approved, false, "the same client key is the same intent: never a second order");
    assert.ok(dup.reasons.some((r) => r.includes("already exists")));
    assert.equal((await ada.query(api.orders.listOrders, { accountId })).length, 1);

    const big = await ada.mutation(api.orders.submit, { accountId, intent: buy(1), clientKey: "big" });
    assert.ok(big.reasons.some((r) => r.includes("limit 2500")), "order notional limit");

    await assert.rejects(t.as("grace").mutation(api.orders.submit, { accountId, intent: buy(0.01), clientKey: "v" }), { code: "FORBIDDEN" });
    await assert.rejects(t.as("lin").mutation(api.orders.resume, { reason: "x" }), { code: "FORBIDDEN" });
    await assert.rejects(agentOf(t).mutation(api.portfolio.setLimits, { accountId, limits: { maxOrderNotional: 1e9 }, reason: "x" }), { code: "FORBIDDEN" });
    await assert.rejects(gw.mutation(api.orders.submit, { accountId, intent: buy(0.01), clientKey: "g" }), { code: "FORBIDDEN" }, "the gateway cannot trade");

    // Dry run: the same verdict, nothing recorded.
    const before = (await ada.query(api.orders.listProposals, { accountId })).length;
    const dry = await agentOf(t).query(api.orders.evaluate, { accountId, intent: buy(1) });
    assert.equal(dry.approved, false);
    assert.equal((await ada.query(api.orders.listProposals, { accountId })).length, before);
  } finally {
    await t.close();
  }
});

test("halt, cancel and flatten are three separate operations", async () => {
  const t = await createTestApp();
  try {
    await setupMarket(t);
    const ada = t.as("ada");
    const accountId = await ada.mutation(api.portfolio.createAccount, { name: "P", mode: "paper", venue: "coinbase", startingCash: 10_000 });
    await longPosition(t, accountId, 0.02);
    const resting = await ada.mutation(api.orders.submit, { accountId, intent: { ...buy(0.01), type: "limit", limitPrice: 40_000 }, clientKey: "resting" });
    assert.ok(resting.approved);

    await t.as("lin").mutation(api.orders.halt, { reason: "drill" });
    const blocked = await ada.mutation(api.orders.submit, { accountId, intent: buy(0.01), clientKey: "after-halt" });
    assert.equal(blocked.approved, false);
    assert.ok(blocked.reasons.some((r) => r.includes("halted")));
    const agentSell = await agentOf(t).mutation(api.orders.submit, { accountId, intent: sell(0.01, { reduceOnly: true }), clientKey: "agent-exit" });
    assert.equal(agentSell.approved, false, "only an operator's flatten passes the kill switch");
    assert.equal((await ada.query(api.orders.listOrders, { accountId, openOnly: true })).length, 1, "halting cancelled nothing");

    const cancelled = await ada.mutation(api.orders.cancelAll, { accountId, reason: "drill" });
    assert.equal(cancelled.cancelled, 1);
    assert.equal((await ada.query(api.portfolio.listPositions, { accountId }))[0].qty, 0.02, "cancelling closed nothing");

    await quoteNow(t, 50_000, 50_001);
    const [flat] = await ada.mutation(api.orders.flatten, { accountId, reason: "drill" });
    assert.ok(flat.approved, flat.reasons.join("; "));
    await sleep(300);
    await quoteNow(t, 50_000, 50_001);
    assert.equal((await ada.query(api.portfolio.listPositions, { accountId })).length, 0, "flat while halted");
    await assert.rejects(agentOf(t).mutation(api.orders.flatten, { accountId, reason: "x" }), { code: "FORBIDDEN" });

    await ada.mutation(api.orders.resume, { reason: "drill over" });
    assert.ok((await ada.mutation(api.orders.submit, { accountId, intent: buy(0.01), clientKey: "resumed" })).approved);
    const types = (await ada.query(api.orders.activity, { subject: "system" })).map((e) => e.type);
    for (const ty of ["trading.halted", "orders.cancelall", "positions.flatten", "trading.resumed"]) assert.ok(types.includes(ty), ty);
  } finally {
    await t.close();
  }
});

test("a daily-loss breaker trips on revaluation and blocks new exposure, never an exit", async () => {
  const t = await createTestApp();
  try {
    await setupMarket(t);
    const ada = t.as("ada");
    const accountId = await ada.mutation(api.portfolio.createAccount, { name: "P", mode: "paper", venue: "coinbase", startingCash: 10_000 });
    await ada.mutation(api.portfolio.setLimits, { accountId, limits: { maxDailyLoss: 20 }, reason: "test" });
    await longPosition(t, accountId, 0.04);
    await quoteNow(t, 49_000, 49_001); // −40 on the position
    const [acct] = await ada.query(api.portfolio.listAccounts);
    const daily = acct.breakers.find((b) => b.name === "daily_loss")!;
    assert.equal(daily.tripped, true, "the breaker tripped when the account was revalued");

    const more = await ada.mutation(api.orders.submit, { accountId, intent: buy(0.01), clientKey: "more" });
    assert.equal(more.approved, false);
    assert.ok(more.reasons.some((r) => r.includes("daily_loss")));
    const exit = await ada.mutation(api.orders.submit, { accountId, intent: sell(0.04, { reduceOnly: true }), clientKey: "exit" });
    assert.ok(exit.approved, `an exit passes: ${exit.reasons.join("; ")}`);
    await assert.rejects(t.as("lin").mutation(api.portfolio.resetBreaker, { accountId, name: "daily_loss", reason: "x" }), { code: "FORBIDDEN" });
    assert.ok((await ada.query(api.orders.activity, { subject: "account" })).some((e) => e.type === "breaker.tripped"));
  } finally {
    await t.close();
  }
});

test("accounts are separate: venues, cash and positions never mix", async () => {
  const t = await createTestApp();
  try {
    const gw = await setupMarket(t);
    await gw.mutation(api.market.upsertInstruments, { instruments: [{ ...coinbaseInstrument(), key: "kraken:BTC/USD", venue: "kraken", symbol: "BTC/USD", provider: "kraken" }] });
    const ada = t.as("ada");
    const a = await ada.mutation(api.portfolio.createAccount, { name: "A", mode: "paper", venue: "coinbase", startingCash: 10_000 });
    const b = await ada.mutation(api.portfolio.createAccount, { name: "B", mode: "simulation", venue: "kraken", startingCash: 5_000 });
    await longPosition(t, a, 0.01);
    const cross = await ada.mutation(api.orders.submit, { accountId: b, intent: buy(0.01), clientKey: "cross" });
    assert.equal(cross.approved, false);
    assert.ok(cross.reasons.some((r) => r.includes("not transferable")));
    assert.equal((await ada.query(api.portfolio.listPositions, { accountId: b })).length, 0);
    const [ra, rb] = await ada.query(api.portfolio.listAccounts);
    assert.ok(ra.cash < 10_000 && rb.cash === 5_000);
    const { revisionId } = await ada.mutation(api.strategies.create, { name: "m", kind: "momentum", instruments: [BTC] });
    await assert.rejects(ada.mutation(api.strategies.assign, { revisionId, accountId: b }), /not transferable/);
    await assert.rejects(ada.mutation(api.portfolio.createAccount, { name: "S", mode: "simulation", venue: "coinbase", execution: "alpaca", startingCash: 1 }), /never sends orders/);
  } finally {
    await t.close();
  }
});

test("thin displayed liquidity fills an order in parts", async () => {
  const t = await createTestApp();
  try {
    await setupMarket(t);
    const ada = t.as("ada");
    const accountId = await ada.mutation(api.portfolio.createAccount, { name: "P", mode: "paper", venue: "coinbase", startingCash: 10_000 });
    await quoteNow(t, 50_000, 50_001, 0.04);
    const { orderId } = await ada.mutation(api.orders.submit, { accountId, intent: buy(0.02), clientKey: "thin" });
    await sleep(300);
    await quoteNow(t, 50_000, 50_001, 0.04); // 25% of 0.04 = 0.01 available
    let [o] = await ada.query(api.orders.listOrders, { accountId });
    assert.equal(o.status, "partially_filled");
    assert.ok(Math.abs(o.filledQty - 0.01) < 1e-12);
    await sleep(5);
    await quoteNow(t, 50_000, 50_002, 0.04);
    [o] = await ada.query(api.orders.listOrders, { accountId });
    assert.equal(o.status, "filled");
    const story = await ada.query(api.orders.explain, { proposalId: o.proposalId });
    assert.equal(story.fills.length, 2);
    assert.notEqual(story.fills[0].observationId, story.fills[1].observationId, "each fill cites its own quote");
    assert.equal(orderId, o.id);

    // Many partial fills on an awkward size: every quantity stays on the venue's 1e-8 grid and they sum exactly.
    const { orderId: odd } = await ada.mutation(api.orders.submit, { accountId, intent: buy(0.0101569), clientKey: "odd" });
    for (let i = 0; i < 12; i++) {
      await sleep(260);
      await quoteNow(t, 50_000, 50_001 + i, 0.0041);
    }
    const parts = (await ada.query(api.orders.listFills, { accountId })).filter((f) => f.orderId === odd);
    assert.ok(parts.length >= 5, `${parts.length} partial fills`);
    for (const f of parts) assert.equal(Math.round(f.qty * 1e8) / 1e8, f.qty, `off-grid fill quantity ${f.qty}`);
    const [oddOrder] = (await ada.query(api.orders.listOrders, { accountId })).filter((x) => x.id === odd);
    assert.equal(oddOrder.status, "filled");
    assert.equal(oddOrder.filledQty, 0.0101569);
    const [pos] = await ada.query(api.portfolio.listPositions, { accountId });
    assert.equal(pos.qty, 0.0301569, "the position is on the grid too");
  } finally {
    await t.close();
  }
});

test("a recommendation is a hypothesis that must cite evidence, and changes nothing by itself", async () => {
  const t = await createTestApp();
  try {
    await setupMarket(t);
    await quoteNow(t, 50_000, 50_001);
    const agent = agentOf(t);
    await assert.rejects(agent.mutation(api.research.recordRecommendation, { kind: "opportunity", summary: "BTC looks cheap", rationale: "", cites: {} }), /must cite/);
    await assert.rejects(agent.mutation(api.research.recordRecommendation, { kind: "opportunity", summary: "x", rationale: "", cites: { observations: ["nope"] } }), /does not exist/);
    const [{ observationId }] = await agent.mutation(api.market.capture, { instrumentKeys: [BTC] });
    const id = await agent.mutation(api.research.recordRecommendation, { kind: "opportunity", summary: "Spread is tight", rationale: "bid/ask 1 apart", cites: { observations: [observationId!] }, model: "test-model" });
    const [rec] = await t.as("ada").query(api.research.list, {});
    assert.equal(rec.id, id);
    assert.equal(rec.author.type, "agent");
    await assert.rejects(agent.mutation(api.research.review, { id, status: "accepted" }), { code: "FORBIDDEN" });
    await t.as("ada").mutation(api.research.review, { id, status: "dismissed", note: "not actionable" });
    assert.equal((await t.as("ada").query(api.orders.listOrders, {})).length, 0, "no order came from it");
  } finally {
    await t.close();
  }
});
