/**
 * The same trading loop against the AppBoundry artifact (trading-engine.app), not the FeltKit server: the
 * application that deploys to AppBoundry is the one that trades. Skipped when the artifact has not been built
 * (`npm run build:appboundry`).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createArtifactTestApp } from "@feltdb/feltkit/testing";
import { api } from "../feltkit/_generated/api.js";
import { BTC, coinbaseInstrument, quote, risingMinutes, sleep, trade } from "./helpers.js";

const ARTIFACT = new URL("../trading-engine.app", import.meta.url).pathname;

test("the AppBoundry artifact runs the loop: stream → decision → risk → order → fill → evidence", { skip: !existsSync(ARTIFACT) && "build the artifact first: npm run build:appboundry" }, async () => {
  const t = await createArtifactTestApp(ARTIFACT);
  try {
    const gw = t.as({ id: "gw", type: "service", roles: ["gateway"] });
    const ada = t.as({ id: "ada", type: "user", roles: ["trader", "owner"] });
    await gw.mutation(api.market.upsertInstruments, { instruments: [coinbaseInstrument()] });
    const accountId = await ada.mutation(api.portfolio.createAccount, { name: "Paper", mode: "paper", venue: "coinbase", startingCash: 10_000 });
    const { revisionId } = await ada.mutation(api.strategies.create, { name: "m", kind: "momentum", params: { lookback: 3, threshold: 0.0005 }, instruments: [BTC] });
    await ada.mutation(api.strategies.assign, { revisionId, accountId });

    const now = Date.now();
    const thisMinute = Math.floor(now / 60_000) * 60_000;
    const r = await gw.mutation(api.market.ingest, { gateway: "t", events: [...risingMinutes(BTC, now, 5), quote(BTC, now - 100, 50_240, 50_241), trade(BTC, Math.max(thisMinute, now - 50), 50_260)] });
    assert.ok(r.decisions >= 1, "the strategy decided inside the artifact");
    await sleep(300);
    await gw.mutation(api.market.ingest, { gateway: "t", events: [quote(BTC, Date.now(), 50_250, 50_251, 5)] });
    const [o] = await ada.query(api.orders.listOrders, { accountId });
    assert.equal(o.status, "filled");
    const story = await ada.query(api.orders.explain, { proposalId: o.proposalId });
    assert.deepEqual(story.events.map((e) => e.type), ["proposal.created", "risk.approved", "order.authorized", "order.filled", "position.changed"]);
    assert.ok(story.fills[0].observation, "evidence snapshots work in the artifact");

    // Backtests and their fingerprints run in the guest too (pure TypeScript SHA-256, no locale data).
    await gw.mutation(api.market.importBars, { dataset: "d", instrumentKey: BTC, interval: 60_000, provider: "coinbase", endpoint: "test", bars: Array.from({ length: 60 }, (_, i) => ({ start: thisMinute - (200 - i) * 60_000, open: 50_000 + i, high: 50_010 + i, low: 49_990 + i, close: 50_005 + i, volume: 3 })) });
    const id = await ada.mutation(api.backtests.run, { kind: "momentum", instruments: [BTC], to: thisMinute - 100 * 60_000 });
    assert.equal((await ada.mutation(api.backtests.reproduce, { backtestId: id })).reproduced, true);

    // Agents are refused live authorization outright in the artifact (no propose-and-approve lifecycle there).
    const agent = t.as({ id: "a", type: "agent", roles: ["agent", "owner"] });
    await assert.rejects(agent.mutation(api.portfolio.authorizeLive, { accountId, confirmation: "x", hours: 1 }), { code: "FORBIDDEN" });
  } finally {
    await t.close();
  }
});
