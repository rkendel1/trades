/**
 * Retention: ticks stream through and are not stored; rolling data is purged; what acted is kept and stays
 * explainable after the data it acted on is gone.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createTestApp } from "@feltdb/feltkit/testing";
import { api } from "../feltkit/_generated/api.js";
import { BTC, quote, setupMarket, trade } from "./helpers.js";

test("hundreds of ticks leave live state and bars, not tick records; holds are counted, not stored", async () => {
  const t = await createTestApp();
  try {
    const gw = await setupMarket(t);
    const ada = t.as("ada");
    const accountId = await ada.mutation(api.portfolio.createAccount, { name: "Sim", mode: "simulation", venue: "coinbase", startingCash: 10_000 });
    // A strategy that never acts on flat prices: every evaluation is a hold.
    const { revisionId } = await ada.mutation(api.strategies.create, { name: "Quiet", kind: "momentum", params: { lookback: 2, threshold: 0.5 }, instruments: [BTC] });
    const assignmentId = await ada.mutation(api.strategies.assign, { revisionId, accountId });
    const now = Date.now();
    const thisMinute = Math.floor(now / 60_000) * 60_000;
    const events = [];
    for (let m = 6; m >= 1; m--) for (let i = 0; i < 40; i++) events.push(trade(BTC, thisMinute - m * 60_000 + i * 1_000, 50_000 + (i % 3)), quote(BTC, thisMinute - m * 60_000 + i * 1_000 + 500, 49_999, 50_001));
    events.push(quote(BTC, now - 10, 49_999, 50_001), trade(BTC, Math.max(thisMinute, now - 5), 50_000));
    const r = await gw.mutation(api.market.ingest, { gateway: "test", events });
    assert.equal(r.received, events.length);
    assert.equal(r.decisions, 0, "no decision acted");

    const st = await ada.query(api.retention.status);
    assert.equal(st.stored.evidenceSnapshots, 0, `${events.length} ticks stored as 0 records`);
    assert.equal(st.stored.quotes, 1, "one live quote per instrument");
    assert.equal(st.stored.liveBars, 7, "six closed minutes and the open one");
    assert.equal(st.stored.decisions, 0, "holds are not stored one by one");
    const [s] = (await ada.query(api.strategies.list))[0].assignments.filter((a) => a.id === assignmentId);
    assert.ok(s.holds >= 4, `holds counted: ${s.holds}`);
    assert.equal(s.lastEvaluation?.signal, "hold");
    const bars = await ada.query(api.market.listBars, { instrumentKey: BTC });
    assert.equal(bars[0].trades, 40, "every trade went into its bar");
  } finally {
    await t.close();
  }
});

test("bars past the window are purged; a decision made on them stays explainable", async () => {
  const t = await createTestApp();
  try {
    const gw = await setupMarket(t);
    const ada = t.as("ada");
    const accountId = await ada.mutation(api.portfolio.createAccount, { name: "Sim", mode: "simulation", venue: "coinbase", startingCash: 10_000 });
    const { revisionId } = await ada.mutation(api.strategies.create, { name: "Old momentum", kind: "momentum", params: { lookback: 2, threshold: 0.0001 }, instruments: [BTC] });
    await ada.mutation(api.strategies.assign, { revisionId, accountId });

    // Five rising minutes, twenty days ago (older than the 14-day live-bar window).
    const old = Math.floor((Date.now() - 20 * 86_400_000) / 60_000) * 60_000;
    const events = [];
    for (let m = 0; m < 5; m++) events.push(trade(BTC, old + m * 60_000 + 1_000, 40_000 + m * 100), trade(BTC, old + m * 60_000 + 30_000, 40_050 + m * 100));
    const r = await gw.mutation(api.market.ingest, { gateway: "test", events });
    assert.ok(r.decisions >= 1, "the strategy acted on the old bars");
    assert.equal(r.purged, 5, "and the same batch purged them: they are past the window");
    assert.equal((await ada.query(api.retention.status)).stored.liveBars, 0);

    // It proposed on a market with no quote: the risk engine refused it, and that verdict is kept.
    const [p] = await ada.query(api.orders.listProposals, { accountId });
    assert.equal(p.approved, false);
    assert.ok(p.reasons.some((x) => x.includes("no quote")));
    const story = await ada.query(api.orders.explain, { proposalId: p.id });
    assert.ok(story.inputs[BTC].length >= 3, "the bars it acted on survive inside the decision");
    assert.equal(story.inputs[BTC][0][1], 40_000, "with their prices");
    assert.equal(story.order, null);
  } finally {
    await t.close();
  }
});
