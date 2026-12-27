/** The deterministic engine: backtests, replay equivalence, accounting, sessions, hashing, risk rules. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createTestApp } from "@feltdb/feltkit/testing";
import { api } from "../feltkit/_generated/api.js";
import { runBacktest } from "../shared/backtest.js";
import { sha256 } from "../shared/hash.js";
import { applyFill, emptyPosition } from "../shared/ledger.js";
import { DEFAULT_LIMITS, evaluateRisk } from "../shared/risk.js";
import { calendarOpen, newYorkOffsetHours } from "../shared/sessions.js";
import { DEFAULT_ASSUMPTIONS } from "../shared/simvenue.js";
import { resolveParams } from "../shared/strategy.js";
import { STRATEGIES } from "../shared/strategies.js";
import type { Instrument } from "../shared/types.js";
import { BTC, coinbaseInstrument, fixtureBars, gatewayOf, setupMarket, trade } from "./helpers.js";

const ins = (): Instrument => ({ ...coinbaseInstrument(), id: BTC });
const bars = () => fixtureBars(BTC).map((b) => ({ ...b, instrumentId: BTC, interval: 60_000, trades: 0 }));
const spec = (kind = "momentum", params: Record<string, unknown> = {}) => ({ strategy: STRATEGIES[kind], params: resolveParams(STRATEGIES[kind], params), instruments: [ins()], bars: { [BTC]: bars() }, startingCash: 10_000, assumptions: DEFAULT_ASSUMPTIONS, limits: DEFAULT_LIMITS });

test("a backtest is deterministic: same inputs, same fingerprint, same result", () => {
  const a = runBacktest(spec());
  const b = runBacktest(spec());
  assert.equal(a.fingerprint, b.fingerprint);
  assert.deepEqual(a.metrics, b.metrics);
  assert.deepEqual(a.fills, b.fills);
  assert.notEqual(runBacktest(spec("momentum", { lookback: 21 })).fingerprint, a.fingerprint, "a parameter is an input");
  assert.notEqual(runBacktest({ ...spec(), assumptions: { ...DEFAULT_ASSUMPTIONS, takerFeeBps: 10 } }).fingerprint, a.fingerprint, "so are the fees");
});

test("no look-ahead: every fill happens at or after the open of the bar after its decision", () => {
  for (const kind of ["momentum", "mean_reversion", "breakout", "trend_following"]) {
    const r = runBacktest(spec(kind));
    for (const o of r.orders.filter((x) => x.approved)) {
      const own = r.fills.filter((f) => f.instrumentId === o.intent.instrumentId && f.time >= o.t);
      assert.ok(own.length === 0 || own[0].time >= o.t, `${kind}: a fill before its decision`);
    }
    for (const f of r.fills) {
      const bar = bars().find((b) => b.start === f.time)!;
      assert.ok(bar, `${kind}: fills happen at a bar open`);
      const half = (DEFAULT_ASSUMPTIONS.spreadBps / 20_000) * bar.open;
      const slip = (DEFAULT_ASSUMPTIONS.slippageBps / 10_000) * bar.open;
      if (f.side === "buy") assert.ok(Math.abs(f.price - (bar.open + half + slip)) < 1e-6, `${kind}: market buy at the open + half spread + slippage`);
    }
  }
});

test("costs are charged: fees match the stated rate on every fill", () => {
  const r = runBacktest(spec());
  assert.ok(r.fills.length > 0);
  for (const f of r.fills) assert.ok(Math.abs(f.fee - (f.qty * f.price * DEFAULT_ASSUMPTIONS.takerFeeBps) / 10_000) < 1e-9);
  assert.ok(Math.abs(r.metrics.fees - r.fills.reduce((s, f) => s + f.fee, 0)) < 1e-9);
  assert.ok(r.metrics.sampleWarning, "a 2,000-minute sample is flagged as too small to judge");
});

test("the live pipeline and the backtester compute the same decision from the same bars", async () => {
  const t = await createTestApp();
  try {
    const gw = await setupMarket(t);
    const ada = t.as("ada");
    const accountId = await ada.mutation(api.portfolio.createAccount, { name: "S", mode: "simulation", venue: "coinbase", startingCash: 10_000 });
    const params = { lookback: 5, threshold: 0.0005 };
    const { revisionId } = await ada.mutation(api.strategies.create, { name: "eq", kind: "momentum", params, instruments: [BTC] });
    await ada.mutation(api.strategies.assign, { revisionId, accountId });

    // Replay 40 recorded minutes as trades (open, high, low, close) shifted to recent time, through ingest.
    const recorded = bars().slice(0, 40);
    const shift = Math.floor(Date.now() / 60_000) * 60_000 - 41 * 60_000 - recorded[0].start;
    const events = recorded.flatMap((b) => [trade(BTC, b.start + shift + 1_000, b.open, b.volume / 4), trade(BTC, b.start + shift + 2_000, b.high, b.volume / 4), trade(BTC, b.start + shift + 3_000, b.low, b.volume / 4), trade(BTC, b.start + shift + 4_000, b.close, b.volume / 4)]);
    await gw.mutation(api.market.ingest, { gateway: "t", events });
    const [d] = (await ada.query(api.strategies.listDecisions, {})).reverse();
    assert.ok(d, "the live pipeline acted");

    const shifted = recorded.map((b) => ({ ...b, start: b.start + shift }));
    const bt = runBacktest({ ...spec("momentum", params), bars: { [BTC]: shifted } });
    const same = bt.decisions.find((x) => x.t === d.barStart + 60_000)!;
    assert.ok(same, "the backtester decided on the same bar");
    assert.equal(same.signal, d.signal);
    assert.ok(Math.abs(same.indicators.roc - d.indicators.roc) < 1e-12, `roc ${same.indicators.roc} vs ${d.indicators.roc}`);
    assert.deepEqual(d.inputs[BTC].slice(-3).map((r) => r[4]), shifted.filter((b) => b.start <= d.barStart).slice(-3).map((b) => b.close), "it saw the same closes");
  } finally {
    await t.close();
  }
});

test("a stored backtest reproduces from its recorded inputs", async () => {
  const t = await createTestApp();
  try {
    const gw = await setupMarket(t);
    const recorded = fixtureBars(BTC).map(({ start, open, high, low, close, volume }) => ({ start, open, high, low, close, volume }));
    await gw.mutation(api.market.importBars, { dataset: "coinbase:BTC-USD:1m", instrumentKey: BTC, interval: 60_000, provider: "coinbase", endpoint: "GET /products/BTC-USD/candles (recorded)", bars: recorded.slice(0, 1000) });
    await gw.mutation(api.market.importBars, { dataset: "coinbase:BTC-USD:1m", instrumentKey: BTC, interval: 60_000, provider: "coinbase", endpoint: "GET /products/BTC-USD/candles (recorded)", bars: recorded.slice(1000) });
    const ada = t.as("ada");
    const id = await ada.mutation(api.backtests.run, { kind: "mean_reversion", instruments: [BTC], params: { period: 30 } });
    const b = (await ada.query(api.backtests.get, { id }))!;
    assert.equal(b.bars, 2000);
    const direct = runBacktest({ ...spec("mean_reversion", { period: 30 }) });
    assert.equal(b.fingerprint, direct.fingerprint, "the app and a direct run agree on the inputs");
    assert.equal((b.metrics as { trades: number }).trades, direct.metrics.trades);
    const again = await ada.mutation(api.backtests.reproduce, { backtestId: id });
    assert.deepEqual(again.differences, []);
    assert.equal(again.reproduced, true);
    const other = await ada.mutation(api.backtests.run, { kind: "momentum", instruments: [BTC] });
    const cmp = await ada.query(api.backtests.compare, { ids: [id, other] });
    assert.ok(cmp.rows.every((r) => r.sameDataset));
  } finally {
    await t.close();
  }
});

test("positions: averaging, partial closes, flips and fees", () => {
  let p = emptyPosition(BTC);
  p = applyFill(p, { instrumentId: BTC, side: "buy", qty: 1, price: 100, fee: 1, time: 0, liquidity: "taker" }).position;
  p = applyFill(p, { instrumentId: BTC, side: "buy", qty: 1, price: 110, fee: 1, time: 0, liquidity: "taker" }).position;
  assert.equal(p.avgPrice, 105);
  const r1 = applyFill(p, { instrumentId: BTC, side: "sell", qty: 0.5, price: 120, fee: 0.5, time: 0, liquidity: "taker" });
  assert.equal(r1.realized, 0.5 * 15 - 0.5);
  const r2 = applyFill(r1.position, { instrumentId: BTC, side: "sell", qty: 2.5, price: 100, fee: 0, time: 0, liquidity: "taker" });
  assert.equal(r2.position.qty, -1);
  assert.equal(r2.position.avgPrice, 100, "a flip opens the new side at the fill price");
  assert.equal(r2.realized, 1.5 * (100 - 105));
  assert.equal(r2.position.fees, 2.5);
});

test("sessions without locale data: US hours across daylight saving, weekends, the FX week", () => {
  assert.equal(newYorkOffsetHours(Date.UTC(2026, 6, 1, 12)), -4);
  assert.equal(newYorkOffsetHours(Date.UTC(2026, 11, 1, 12)), -5);
  assert.equal(newYorkOffsetHours(Date.UTC(2026, 2, 8, 6, 59)), -5, "before 02:00 EST on the second Sunday of March");
  assert.equal(newYorkOffsetHours(Date.UTC(2026, 2, 8, 7, 0)), -4);
  assert.equal(calendarOpen("us_equities", Date.UTC(2026, 6, 1, 13, 29)).open, false, "09:29 EDT");
  assert.equal(calendarOpen("us_equities", Date.UTC(2026, 6, 1, 13, 30)).open, true, "09:30 EDT");
  assert.equal(calendarOpen("us_equities", Date.UTC(2026, 11, 1, 14, 30)).open, true, "09:30 EST");
  assert.equal(calendarOpen("us_equities", Date.UTC(2026, 11, 26, 15)).open, false, "Saturday");
  assert.equal(calendarOpen("fx_24x5", Date.UTC(2026, 11, 26, 15)).open, false, "FX closed on Saturday");
  assert.equal(calendarOpen("24x7", Date.UTC(2026, 11, 26, 15)).open, true);
});

test("sha256 matches the standard test vectors", () => {
  assert.equal(sha256(""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  assert.equal(sha256("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  assert.equal(sha256("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"), "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1");
});

test("risk rules: shorts, closed sessions, wide spreads and concentration are refused", () => {
  const now = Date.UTC(2026, 11, 26, 15); // a Saturday
  const base = {
    now,
    instrument: ins(),
    quote: { bid: 100, ask: 100.01, eventTime: now - 100, receivedAt: now - 50 },
    account: { mode: "paper", cash: 10_000, equity: 10_000, peakEquity: 10_000, dayStartEquity: 10_000, venue: "coinbase" },
    positions: [],
    openOrders: [],
    recentIntentKeys: [],
    ordersLastMinute: 0,
    controls: { tradingHalted: false, breakers: [] },
    limits: DEFAULT_LIMITS,
  };
  const p = { accountId: "a", instrumentId: BTC, venue: "coinbase", side: "buy" as const, qty: 1, type: "market" as const, intentKey: "k", origin: "strategy" as const };
  assert.equal(evaluateRisk(p, base).approved, true);
  const short = evaluateRisk({ ...p, side: "sell" }, base);
  assert.ok(short.reasons.some((r) => r.includes("not shortable")));
  const equity = evaluateRisk(p, { ...base, instrument: { ...ins(), session: "us_equities" } });
  assert.ok(equity.reasons.some((r) => r.includes("weekend")));
  const wide = evaluateRisk(p, { ...base, quote: { ...base.quote, ask: 101 } });
  assert.ok(wide.reasons.some((r) => r.includes("spread")));
  const conc = evaluateRisk({ ...p, qty: 20 }, { ...base, account: { ...base.account, equity: 3_000 } });
  assert.ok(conc.reasons.some((r) => r.includes("of equity")));
  assert.equal(conc.checks.filter((c) => !c.passed).length, conc.reasons.length, "every failed check is reported, not only the first");
});
