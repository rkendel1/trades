/** Test helpers: a gateway principal, a Coinbase instrument as the venue describes it, and event builders. */
import { readFileSync } from "node:fs";
import { api } from "../feltkit/_generated/api.js";

export const BTC = "coinbase:BTC-USD";
export const ETH = "coinbase:ETH-USD";

export const gatewayOf = (t: { as: (who: { id: string; type: string; roles: string[] }) => any }) => t.as({ id: "gw-test", type: "service", roles: ["gateway"] });
export const agentOf = (t: { as: (who: { id: string; type: string; roles: string[] }) => any }) => t.as({ id: "analyst", type: "agent", roles: ["agent"] });

/** The instrument as recorded from Coinbase's GET /products/BTC-USD (tests/fixtures). */
export function coinbaseInstrument(key = BTC) {
  const symbol = key.split(":")[1];
  const fixture = JSON.parse(readFileSync(new URL(`./fixtures/coinbase-${symbol.toLowerCase()}-1m.json`, import.meta.url), "utf8"));
  const p = fixture.product;
  return {
    key,
    venue: "coinbase",
    symbol,
    assetClass: "crypto" as const,
    base: p.base_currency,
    quote: p.quote_currency,
    priceIncrement: Number(p.quote_increment),
    sizeIncrement: Number(p.base_increment),
    minSize: Number(p.base_increment),
    minNotional: Number(p.min_market_funds),
    session: "24x7" as const,
    contractSize: 1,
    settlement: "T+0",
    shortable: false,
    status: "online" as const,
    provider: "coinbase",
    raw: JSON.stringify(p),
  };
}

export function fixtureBars(key = BTC): Array<{ start: number; open: number; high: number; low: number; close: number; volume: number }> {
  const symbol = key.split(":")[1];
  return JSON.parse(readFileSync(new URL(`./fixtures/coinbase-${symbol.toLowerCase()}-1m.json`, import.meta.url), "utf8")).bars;
}

let seq = 1_000;
export const trade = (key: string, t: number, price: number, size = 0.5) => ({ kind: "trade" as const, provider: "coinbase", instrumentKey: key, stream: "matches", sequence: ++seq, providerEventId: `t${seq}`, eventTime: t, receivedAt: t + 30, trade: { price, size, side: "buy" as const }, raw: JSON.stringify({ type: "match", price: String(price), size: String(size), time: new Date(t).toISOString(), sequence: seq }) });
export const quote = (key: string, t: number, bid: number, ask: number, size = 2) => ({ kind: "quote" as const, provider: "coinbase", instrumentKey: key, stream: "ticker", sequence: ++seq, eventTime: t, receivedAt: t + 30, quote: { bid, ask, bidSize: size, askSize: size, last: (bid + ask) / 2 }, raw: JSON.stringify({ type: "ticker", best_bid: String(bid), best_ask: String(ask), time: new Date(t).toISOString(), sequence: seq }) });

export async function setupMarket(t: any, keys = [BTC]) {
  const gw = gatewayOf(t);
  await gw.mutation(api.market.reportProvider, { name: "coinbase", displayName: "Coinbase Exchange", environment: "public", assetClasses: ["crypto"], capabilities: { live: true, quotes: true, trades: true, historical: true, submit: false }, health: "connected", detail: "test", streams: 1, reconnects: 0 });
  await gw.mutation(api.market.upsertInstruments, { instruments: keys.map((k) => coinbaseInstrument(k)) });
  return gw;
}

/** Past closed minutes of rising trades, ending with the current minute open: closes `minutes` bars. */
export function risingMinutes(key: string, now: number, minutes: number, from = 50_000, step = 50) {
  const events = [];
  const thisMinute = Math.floor(now / 60_000) * 60_000;
  for (let i = minutes; i >= 1; i--) {
    const start = thisMinute - i * 60_000;
    const p = from + (minutes - i) * step;
    events.push(trade(key, start + 1_000, p), trade(key, start + 30_000, p + step / 2));
  }
  return events;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
