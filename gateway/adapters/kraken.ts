/**
 * Kraken: public market data (no key).
 *   discovery  GET https://api.kraken.com/0/public/AssetPairs (REST names BTC "XBT"; v2 streams name it "BTC")
 *   live       wss://ws.kraken.com/v2  channels ticker (bid/ask with sizes, timestamp), trade, heartbeat
 *   history    GET /0/public/OHLC (the most recent 720 bars of an interval)
 * Not implemented: trade catch-up after a reconnect (a gap is recorded as reconnects and missing bars instead).
 */
import { bounded, declare, type DiscoveredInstrument, type HistoryBar, type IngestEvent, type MarketDataAdapter, type StreamHandle } from "../adapter.js";
import { ResilientSocket } from "../socket.js";

const REST = "https://api.kraken.com/0/public";
const key = (symbol: string) => `kraken:${symbol}`;
const toV2 = (wsname: string) => wsname.replace(/^XBT\//, "BTC/").replace(/^XDG\//, "DOGE/");
const toRestPair = (symbol: string) => symbol.replace(/^BTC\//, "XBT/").replace(/^DOGE\//, "XDG/").replace("/", "");

async function getJson(url: string) {
  const r = await fetch(url, { headers: { accept: "application/json" } });
  if (!r.ok) throw new Error(`${url} → HTTP ${r.status}`);
  const body = await r.json();
  if (body.error?.length) throw new Error(`kraken: ${body.error.join(", ")}`);
  return body.result;
}

export function parseKraken(data: string, receivedAt: number): IngestEvent[] {
  const m = JSON.parse(data);
  if (m.channel === "ticker" && Array.isArray(m.data)) {
    return m.data.map((d: { symbol: string; bid: number; bid_qty: number; ask: number; ask_qty: number; last: number; timestamp: string }) => ({
      kind: "quote" as const,
      provider: "kraken",
      instrumentKey: key(d.symbol),
      stream: "ticker",
      eventTime: Date.parse(d.timestamp),
      receivedAt,
      quote: { bid: d.bid, ask: d.ask, bidSize: d.bid_qty, askSize: d.ask_qty, last: d.last },
      raw: bounded(data),
    }));
  }
  if (m.channel === "trade" && Array.isArray(m.data)) {
    return m.data.map((d: { symbol: string; side: "buy" | "sell"; price: number; qty: number; trade_id: number; timestamp: string }) => ({
      kind: "trade" as const,
      provider: "kraken",
      instrumentKey: key(d.symbol),
      stream: "trade",
      providerEventId: String(d.trade_id),
      eventTime: Date.parse(d.timestamp),
      receivedAt,
      trade: { price: d.price, size: d.qty, side: d.side },
      raw: bounded(JSON.stringify(d)),
    }));
  }
  if (m.channel === "status" && Array.isArray(m.data) && m.data[0]?.system && m.data[0].system !== "online") {
    // Exchange-wide status (maintenance, cancel_only, post_only): reported against no single instrument here;
    // the provider's health shows it.
    return [];
  }
  return [];
}

export class KrakenAdapter implements MarketDataAdapter {
  readonly name = "kraken";
  readonly displayName = "Kraken (public market data)";
  readonly environment = "public" as const;
  readonly assetClasses = ["crypto" as const];
  readonly historyEndpoint = `${REST}/OHLC`;

  capabilities() {
    return declare("marketDiscovery", "instrumentDiscovery", "historical", "live", "trades", "quotes");
  }

  async discover(symbols?: string[]): Promise<DiscoveredInstrument[]> {
    const pairs = (await getJson(`${REST}/AssetPairs`)) as Record<string, { wsname?: string; base: string; quote: string; tick_size: string; lot_decimals: number; ordermin: string; costmin?: string; status: string }>;
    return Object.values(pairs)
      .filter((p) => p.wsname)
      .map((p) => ({ ...p, symbol: toV2(p.wsname!) }))
      .filter((p) => !symbols || symbols.includes(p.symbol))
      .map((p) => {
        const [base, quote] = p.symbol.split("/");
        return {
          key: key(p.symbol),
          venue: "kraken",
          symbol: p.symbol,
          assetClass: "crypto" as const,
          base,
          quote,
          priceIncrement: Number(p.tick_size),
          sizeIncrement: 10 ** -p.lot_decimals,
          minSize: Number(p.ordermin),
          minNotional: Number(p.costmin ?? 0),
          session: "24x7" as const,
          contractSize: 1,
          settlement: "T+0",
          shortable: false,
          status: p.status === "online" ? ("online" as const) : ("halted" as const),
          provider: "kraken",
          raw: bounded(JSON.stringify(p), 4000),
        };
      });
  }

  async history(symbol: string, intervalMs: number, from: number, to: number): Promise<HistoryBar[]> {
    const minutes = intervalMs / 60_000;
    const rows = (await getJson(`${REST}/OHLC?pair=${toRestPair(symbol)}&interval=${minutes}&since=${Math.floor(from / 1000)}`)) as Record<string, unknown>;
    const series = Object.entries(rows).find(([k]) => k !== "last")?.[1] as Array<[number, string, string, string, string, string, string, number]>;
    const nowBar = Math.floor(Date.now() / intervalMs) * intervalMs;
    return (series ?? []).map(([t, o, h, l, c, , v]) => ({ start: t * 1000, open: Number(o), high: Number(h), low: Number(l), close: Number(c), volume: Number(v) })).filter((b) => b.start >= from && b.start <= to && b.start < nowBar);
  }

  stream(symbols: string[], emit: (events: IngestEvent[]) => void): StreamHandle {
    let lastHeartbeatAt: number | undefined;
    const socket = new ResilientSocket({
      name: "kraken",
      url: "wss://ws.kraken.com/v2",
      subscribe: () => [
        { method: "subscribe", params: { channel: "ticker", symbol: symbols } },
        { method: "subscribe", params: { channel: "trade", symbol: symbols, snapshot: false } },
      ],
      silenceMs: 10_000,
      onMessage: (data, receivedAt) => {
        if (data === '{"channel":"heartbeat"}') {
          lastHeartbeatAt = receivedAt;
          return;
        }
        const events = parseKraken(data, receivedAt);
        if (events.length) emit(events);
      },
    });
    return { stats: () => ({ ...socket.state, ...(lastHeartbeatAt ? { lastHeartbeatAt } : {}) }), close: () => socket.close(), ...{ socket } };
  }
}
