/**
 * The thin loop, end to end, through the real application on its own FeltDB instance:
 * one stream → one instrument → one strategy → one risk evaluation → one paper order → one confirmed simulated fill,
 * then the evidence that reconstructs it, and a restart that keeps all of it.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createTestApp } from "@feltdb/feltkit/testing";
import { api } from "../feltkit/_generated/api.js";
import { BTC, quote, risingMinutes, setupMarket, sleep, trade } from "./helpers.js";

test("a live momentum decision becomes a risk-approved paper order, fills against a later quote, and is fully explained", async () => {
  const t = await createTestApp();
  try {
    const gw = await setupMarket(t);
    const ada = t.as("ada");
    const accountId = await ada.mutation(api.portfolio.createAccount, { name: "Paper BTC", mode: "paper", venue: "coinbase", startingCash: 10_000 });
    const { revisionId } = await ada.mutation(api.strategies.create, { name: "BTC momentum", kind: "momentum", params: { lookback: 3, threshold: 0.0005, notional: 1000 }, instruments: [BTC] });
    const assignmentId = await ada.mutation(api.strategies.assign, { revisionId, accountId });

    // Five closed rising minutes, a fresh quote, and one trade in the current minute closes the last bar.
    const now = Date.now();
    const thisMinute = Math.floor(now / 60_000) * 60_000;
    const r1 = await gw.mutation(api.market.ingest, { gateway: "test", events: [...risingMinutes(BTC, now, 5), quote(BTC, now - 100, 50_240, 50_241), trade(BTC, Math.max(thisMinute, now - 50), 50_260)] });
    assert.equal(r1.duplicates, 0);
    assert.ok(r1.barsClosed >= 4, `bars closed: ${r1.barsClosed}`);
    assert.ok(r1.decisions >= 1);

    const [order] = await ada.query(api.orders.listOrders, { accountId });
    assert.ok(order, "the strategy's proposal was approved into an order");
    assert.equal(order.status, "open");
    assert.equal(order.side, "buy");
    assert.equal(order.mode, "paper");
    assert.equal(order.filledQty, 0, "the quote the decision saw cannot fill it (latency assumption)");

    // A later quote, after the latency assumption, fills it at the ask plus slippage.
    await sleep(300);
    const fillQuoteAt = Date.now();
    const r2 = await gw.mutation(api.market.ingest, { gateway: "test", events: [quote(BTC, fillQuoteAt, 50_250, 50_251, 5)] });
    assert.equal(r2.fills, 1);
    const [filled] = await ada.query(api.orders.listOrders, { accountId });
    assert.equal(filled.status, "filled");
    assert.ok(filled.avgFillPrice > 50_251 && filled.avgFillPrice < 50_262, `fill price ${filled.avgFillPrice}`);

    const [pos] = await ada.query(api.portfolio.listPositions, { accountId });
    assert.ok(Math.abs(pos.qty - filled.qty) < 1e-12);

    // Reconstruct: observation → bars → decision → risk → order → fill → position.
    const story = await ada.query(api.orders.explain, { proposalId: filled.proposalId });
    assert.equal(story.decision?.assignmentId, assignmentId);
    assert.ok(story.decision!.indicators.roc > 0.0005);
    assert.ok(story.inputs[BTC].length >= 4, "the decision embeds the closed bars it acted on");
    assert.ok(story.observations.some((o) => o.reason === "decision" && o.kind === "quote" && o.raw.includes("ticker")), "and the quote it acted on, with the venue's raw message");
    assert.ok(story.proposal.approved && story.proposal.checks.length >= 15);
    assert.equal(story.fills.length, 1);
    assert.equal(story.fills[0].observation?.eventTime, fillQuoteAt, "the fill cites the quote it filled against");
    assert.equal(story.fills[0].observation?.reason, "fill");
    assert.deepEqual(
      story.events.map((e) => e.type),
      ["proposal.created", "risk.approved", "order.authorized", "order.filled", "position.changed"],
    );

    // More points than one FeltDB page (1,000) can be asked for: the query follows the cursor.
    await ada.query(api.portfolio.equityCurve, { accountId, limit: 5000 });

    // A restart is a new runtime on the same state: nothing lost, nothing doubled.
    await t.restart();
    const after = t.as("ada");
    const [pos2] = await after.query(api.portfolio.listPositions, { accountId });
    assert.equal(pos2.qty, pos.qty);
    assert.equal((await after.query(api.orders.listOrders, { accountId })).length, 1);
    const [acct] = await after.query(api.portfolio.listAccounts);
    assert.ok(Math.abs(acct.cash - (10_000 - filled.qty * filled.avgFillPrice - filled.fees)) < 1e-6, "cash = start − cost − fees");
  } finally {
    await t.close();
  }
});
