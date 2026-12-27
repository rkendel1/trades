/**
 * Coinbase Exchange: public market data (no key).
 *   discovery  GET https://api.exchange.coinbase.com/products
 *   live       wss://ws-feed.exchange.coinbase.com  channels ticker (best bid/ask with sizes), matches (trades), heartbeat
 *   history    GET /products/{id}/candles (≤ 300 per request)
 *   catch-up   GET /products/{id}/trades after a reconnect (the last 1,000 trades; older gaps stay gaps)
 * Coinbase's sequence numbers are per product across channels, so a jump within one channel is not a gap.
 * Execution: none here (Coinbase's sandbox needs keys this adapter does not take); see alpaca.ts.
 */
import { bounded, declare, type DiscoveredInstrument, type HistoryBar, type IngestEvent, type MarketDataAdapter, type StreamHandle } from "../adapter.js";
import { log } from "../log.js";
import { ResilientSocket } from "../socket.js";

const REST = "https://api.exchange.coinbase.com";
const WS = "wss://ws-feed.exchange.coinbase.com";
const key = (symbol: string) => `coinbase:${symbol}`;

async function getJson(url: string) {
  const r = await fetch(url, { headers: { accept: "application/json" } });
  if (!r.ok) throw new Error(`${url} → HTTP ${r.status}`);
  return r.json();
}

interface Product {
  id: string;
  base_currency: string;
  quote_currency: string;
  quote_increment: string;
  base_increment: string;
  min_market_funds: string;
  status: string;
  trading_disabled?: boolean;
  cancel_only?: boolean;
}

export function productToInstrument(p: Product): DiscoveredInstrument {
  return {
    key: key(p.id),
    venue: "coinbase",
    symbol: p.id,
    assetClass: "crypto",
    base: p.base_currency,
    quote: p.quote_currency,
    priceIncrement: Number(p.quote_increment),
    sizeIncrement: Number(p.base_increment),
    minSize: Number(p.base_increment),
    minNotional: Number(p.min_market_funds),
    session: "24x7",
    contractSize: 1,
    settlement: "T+0",
    shortable: false,
    status: p.status === "online" && !p.trading_disabled && !p.cancel_only ? "online" : p.status === "offline" ? "closed" : "halted",
    provider: "coinbase",
    raw: bounded(JSON.stringify(p), 4000),
  };
}

/** Parse one feed message into normalized events (exported for tests with recorded messages). */
export function parseCoinbase(data: string, receivedAt: number): { events: IngestEvent[]; heartbeat?: { productId: string; lastTradeId: number } } {
  const m = JSON.parse(data);
  if (m.type === "ticker" && m.best_bid && m.best_ask) {
    return {
      events: [
        {
          kind: "quote",
          provider: "coinbase",
          instrumentKey: key(m.product_id),
          stream: "ticker",
          sequence: m.sequence,
          contiguous: false,
          eventTime: Date.parse(m.time),
          receivedAt,
          quote: { bid: Number(m.best_bid), ask: Number(m.best_ask), bidSize: Number(m.best_bid_size), askSize: Number(m.best_ask_size), last: Number(m.price) },
          raw: bounded(data),
        },
      ],
    };
  }
  if ((m.type === "match" || m.type === "last_match") && m.trade_id !== undefined) {
    return {
      events: [
        {
          kind: "trade",
          provider: "coinbase",
          instrumentKey: key(m.product_id),
          stream: "matches",
          ...(m.type === "match" ? { sequence: m.sequence } : {}),
          contiguous: false,
          providerEventId: String(m.trade_id),
          eventTime: Date.parse(m.time),
          receivedAt,
          // Coinbase reports the maker's side; the taker (aggressor) is the opposite.
          trade: { price: Number(m.price), size: Number(m.size), side: m.side === "buy" ? "sell" : "buy" },
          raw: bounded(data),
        },
      ],
    };
  }
  if (m.type === "heartbeat") return { events: [], heartbeat: { productId: m.product_id, lastTradeId: m.last_trade_id } };
  if (m.type === "error") throw new Error(`coinbase error: ${m.message} ${m.reason ?? ""}`);
  return { events: [] };
}

export class CoinbaseAdapter implements MarketDataAdapter {
  readonly name = "coinbase";
  readonly displayName = "Coinbase Exchange (public market data)";
  readonly environment = "public" as const;
  readonly assetClasses = ["crypto" as const];
  readonly historyEndpoint = `${REST}/products/{id}/candles`;

  capabilities() {
    return declare("marketDiscovery", "instrumentDiscovery", "historical", "live", "trades", "quotes");
  }

  async discover(symbols?: string[]) {
    const all = (await getJson(`${REST}/products`)) as Product[];
    return all.filter((p) => !symbols || symbols.includes(p.id)).map(productToInstrument);
  }

  async history(symbol: string, intervalMs: number, from: number, to: number): Promise<HistoryBar[]> {
    const g = intervalMs / 1000;
    if (![60, 300, 900, 3600, 21600, 86400].includes(g)) throw new Error(`Coinbase candles come in 1m, 5m, 15m, 1h, 6h or 1d, not ${g}s`);
    const out = new Map<number, HistoryBar>();
    for (let end = to; end > from; end -= 300 * intervalMs) {
      const start = Math.max(from, end - 300 * intervalMs);
      const rows = (await getJson(`${REST}/products/${symbol}/candles?granularity=${g}&start=${new Date(start).toISOString()}&end=${new Date(end).toISOString()}`)) as number[][];
      for (const [t, low, high, open, close, volume] of rows) out.set(t * 1000, { start: t * 1000, open, high, low, close, volume });
      await new Promise((r) => setTimeout(r, 350)); // public rate limit: stay well under 10 requests/second
    }
    // The current, still-forming candle is not a closed bar.
    const nowBar = Math.floor(Date.now() / intervalMs) * intervalMs;
    return [...out.values()].filter((b) => b.start < nowBar && b.start >= from).sort((a, b) => a.start - b.start);
  }

  stream(symbols: string[], emit: (events: IngestEvent[]) => void): StreamHandle {
    const lastTradeId = new Map<string, number>();
    let lastHeartbeatAt: number | undefined;
    const catchUp = async (downtimeMs: number) => {
      for (const s of symbols) {
        const since = lastTradeId.get(s);
        if (since === undefined) continue;
        try {
          const rows = (await getJson(`${REST}/products/${s}/trades?limit=1000`)) as Array<{ trade_id: number; side: string; size: string; price: string; time: string }>;
          const missed = rows.filter((t) => t.trade_id > since).sort((a, b) => a.trade_id - b.trade_id);
          const receivedAt = Date.now();
          emit(missed.map((t) => ({ kind: "trade", provider: "coinbase", instrumentKey: key(s), stream: "matches", contiguous: false, providerEventId: String(t.trade_id), eventTime: Date.parse(t.time), receivedAt, trade: { price: Number(t.price), size: Number(t.size), side: t.side === "buy" ? "sell" : "buy" }, raw: bounded(JSON.stringify({ source: "rest-catch-up", ...t })) })));
          const complete = rows.length < 1000 || rows.some((t) => t.trade_id === since + 1);
          log(complete ? "info" : "warn", "coinbase.catch_up", { symbol: s, downtimeMs, recovered: missed.length, complete });
        } catch (e) {
          log("error", "coinbase.catch_up_failed", { symbol: s, error: (e as Error).message });
        }
      }
    };
    const socket = new ResilientSocket({
      name: "coinbase",
      url: WS,
      subscribe: () => [{ type: "subscribe", product_ids: symbols, channels: ["ticker", "matches", "heartbeat"] }],
      silenceMs: 10_000,
      onReconnect: (ms) => void catchUp(ms),
      onMessage: (data, receivedAt) => {
        const { events, heartbeat } = parseCoinbase(data, receivedAt);
        if (heartbeat) lastHeartbeatAt = receivedAt;
        for (const e of events) if (e.kind === "trade" && e.providerEventId) lastTradeId.set(e.instrumentKey.slice(9), Math.max(lastTradeId.get(e.instrumentKey.slice(9)) ?? 0, Number(e.providerEventId)));
        if (events.length) emit(events);
      },
    });
    return { stats: () => ({ ...socket.state, ...(lastHeartbeatAt ? { lastHeartbeatAt } : {}) }), close: () => socket.close(), ...{ socket } };
  }
}
