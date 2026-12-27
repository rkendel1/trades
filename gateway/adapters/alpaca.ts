/**
 * Alpaca: US equities and crypto market data, and paper (or, separately authorized, live) execution.
 * Keys come only from the gateway's environment (ALPACA_KEY_ID, ALPACA_SECRET_KEY): never sent to the app,
 * never logged. Without them this adapter declares no capability.
 *
 *   discovery  GET {trading}/v2/assets?status=active&asset_class=us_equity|crypto
 *   live       wss://stream.data.alpaca.markets/v2/iex (stocks, free IEX feed), /v1beta3/crypto/us (crypto)
 *   history    GET https://data.alpaca.markets/v2/stocks/{symbol}/bars, /v1beta3/crypto/us/bars
 *   orders     POST /v2/orders (client_order_id = the app's clientOrderId; Alpaca refuses a duplicate),
 *              GET /v2/orders:by_client_order_id, DELETE /v2/orders/{id}
 *   account    GET /v2/account, GET /v2/positions
 *
 * Fills are reconciled by polling each order's cumulative filled_qty / filled_avg_price (not the trade_updates
 * stream): every increase is reported as one fill keyed by (order, cumulative quantity), so a re-poll reports
 * nothing twice. Fees are reported as 0: Alpaca charges no commission on equities; crypto fees are taken in the
 * asset and are not visible on the order (a stated limitation).
 *
 * Verification status: written against Alpaca's documented API and tested with recorded response shapes.
 * NOT yet verified against Alpaca's paper servers (no keys were available when it was built).
 */
import { bounded, declare, none, type Capabilities, type DiscoveredInstrument, type HistoryBar, type IngestEvent, type MarketDataAdapter, type StreamHandle } from "../adapter.js";
import { log } from "../log.js";
import { ResilientSocket } from "../socket.js";

export interface AlpacaConfig {
  keyId?: string;
  secret?: string;
  /** Live trading needs both: ALPACA_LIVE=1 and TRADING_LIVE_ENABLED=1. Otherwise paper. */
  live: boolean;
  fetch?: typeof fetch;
}

export const alpacaConfigFromEnv = (): AlpacaConfig => ({
  keyId: process.env.ALPACA_KEY_ID,
  secret: process.env.ALPACA_SECRET_KEY,
  live: process.env.ALPACA_LIVE === "1" && process.env.TRADING_LIVE_ENABLED === "1",
});

const key = (symbol: string) => `alpaca:${symbol}`;
const isCrypto = (symbol: string) => symbol.includes("/");

export interface VenueOrder {
  id: string;
  client_order_id: string;
  status: string;
  filled_qty: string;
  filled_avg_price: string | null;
  qty: string | null;
  symbol: string;
  side: string;
  type: string;
}

export class AlpacaError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body: string,
  ) {
    super(message);
  }
}

export class AlpacaAdapter implements MarketDataAdapter {
  readonly name = "alpaca";
  readonly displayName: string;
  readonly environment: "paper" | "live";
  readonly assetClasses = ["equity" as const, "crypto" as const];
  readonly historyEndpoint = "https://data.alpaca.markets/v2/stocks/{symbol}/bars";
  private readonly trading: string;
  private readonly f: typeof fetch;

  constructor(private readonly cfg: AlpacaConfig) {
    this.environment = cfg.live ? "live" : "paper";
    this.displayName = cfg.live ? "Alpaca (LIVE trading)" : "Alpaca (paper trading)";
    this.trading = cfg.live ? "https://api.alpaca.markets" : "https://paper-api.alpaca.markets";
    this.f = cfg.fetch ?? fetch;
  }

  get configured() {
    return !!(this.cfg.keyId && this.cfg.secret);
  }

  capabilities(): Capabilities {
    if (!this.configured) return none();
    return declare("marketDiscovery", "instrumentDiscovery", "historical", "live", "trades", "quotes", "balances", "positions", "submit", "cancel", "orderStatus", "executions");
  }

  private async call(method: string, url: string, body?: unknown) {
    if (!this.configured) throw new AlpacaError("Alpaca keys are not configured (ALPACA_KEY_ID, ALPACA_SECRET_KEY)", 0, "");
    const r = await this.f(url, {
      method,
      headers: { "APCA-API-KEY-ID": this.cfg.keyId!, "APCA-API-SECRET-KEY": this.cfg.secret!, accept: "application/json", ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await r.text();
    if (!r.ok) throw new AlpacaError(`${method} ${new URL(url).pathname} → HTTP ${r.status}`, r.status, text.slice(0, 1000));
    return text ? JSON.parse(text) : null;
  }

  // ---- Market data ----

  async discover(symbols?: string[]): Promise<DiscoveredInstrument[]> {
    const out: DiscoveredInstrument[] = [];
    for (const cls of ["us_equity", "crypto"]) {
      const assets = (await this.call("GET", `${this.trading}/v2/assets?status=active&asset_class=${cls}`)) as Array<Record<string, any>>;
      for (const a of assets) {
        if (symbols && !symbols.includes(a.symbol)) continue;
        if (!a.tradable) continue;
        const crypto = cls === "crypto";
        out.push({
          key: key(a.symbol),
          venue: "alpaca",
          symbol: a.symbol,
          assetClass: crypto ? "crypto" : "equity",
          base: crypto ? a.symbol.split("/")[0] : a.symbol,
          quote: crypto ? a.symbol.split("/")[1] : "USD",
          // Equities: penny ticks above $1 (sub-penny below is not modelled); fractional where Alpaca allows it.
          priceIncrement: crypto ? Number(a.price_increment ?? 0.01) : 0.01,
          sizeIncrement: crypto ? Number(a.min_trade_increment ?? 1e-9) : a.fractionable ? 1e-9 : 1,
          minSize: crypto ? Number(a.min_order_size ?? 0) : a.fractionable ? 1e-9 : 1,
          minNotional: crypto ? 1 : a.fractionable ? 1 : 0,
          session: crypto ? "24x7" : "us_equities",
          contractSize: 1,
          settlement: crypto ? "T+0" : "T+1",
          shortable: !crypto && !!a.shortable && !!a.easy_to_borrow,
          status: "online",
          provider: "alpaca",
          raw: bounded(JSON.stringify(a), 4000),
        });
      }
    }
    return out;
  }

  async history(symbol: string, intervalMs: number, from: number, to: number): Promise<HistoryBar[]> {
    const tf = intervalMs === 60_000 ? "1Min" : intervalMs === 3_600_000 ? "1Hour" : intervalMs === 86_400_000 ? "1Day" : null;
    if (!tf) throw new Error("Alpaca history: 1m, 1h or 1d");
    const out: HistoryBar[] = [];
    let token: string | undefined;
    do {
      const base = isCrypto(symbol)
        ? `https://data.alpaca.markets/v1beta3/crypto/us/bars?symbols=${encodeURIComponent(symbol)}`
        : `https://data.alpaca.markets/v2/stocks/${encodeURIComponent(symbol)}/bars?feed=iex&adjustment=raw`;
      const body = await this.call("GET", `${base}&timeframe=${tf}&start=${new Date(from).toISOString()}&end=${new Date(to).toISOString()}&limit=10000${token ? `&page_token=${token}` : ""}`);
      const rows = (isCrypto(symbol) ? body.bars?.[symbol] : body.bars) ?? [];
      for (const b of rows) out.push({ start: Date.parse(b.t), open: b.o, high: b.h, low: b.l, close: b.c, volume: b.v });
      token = body.next_page_token ?? undefined;
    } while (token);
    return out;
  }

  stream(symbols: string[], emit: (events: IngestEvent[]) => void): StreamHandle {
    const groups = [
      { name: "alpaca-stocks", url: "wss://stream.data.alpaca.markets/v2/iex", symbols: symbols.filter((s) => !isCrypto(s)) },
      { name: "alpaca-crypto", url: "wss://stream.data.alpaca.markets/v1beta3/crypto/us", symbols: symbols.filter(isCrypto) },
    ].filter((g) => g.symbols.length);
    const sockets = groups.map(
      (g) =>
        new ResilientSocket({
          name: g.name,
          url: g.url,
          // Auth first, subscribe second; Alpaca answers each with a control message.
          subscribe: () => [{ action: "auth", key: this.cfg.keyId, secret: this.cfg.secret }, { action: "subscribe", trades: g.symbols, quotes: g.symbols }],
          // Equities are silent outside market hours: a long silence is normal there.
          silenceMs: isCrypto(g.symbols[0]) ? 60_000 : 30 * 60_000,
          onMessage: (data, receivedAt) => {
            const events = parseAlpaca(data, receivedAt);
            if (events.length) emit(events);
          },
        }),
    );
    return {
      stats: () => ({ connected: sockets.every((s) => s.state.connected), reconnects: sockets.reduce((n, s) => n + s.state.reconnects, 0), detail: sockets.map((s) => s.state.detail).join("; "), lastMessageAt: Math.max(0, ...sockets.map((s) => s.state.lastMessageAt ?? 0)) || undefined }),
      close: () => sockets.forEach((s) => s.close()),
    };
  }

  // ---- Execution ----

  submit(o: { symbol: string; side: string; type: string; qty: number; limitPrice?: number; stopPrice?: number; clientOrderId: string }): Promise<VenueOrder> {
    return this.call("POST", `${this.trading}/v2/orders`, {
      symbol: o.symbol,
      qty: String(o.qty),
      side: o.side,
      type: o.type,
      time_in_force: isCrypto(o.symbol) ? "gtc" : "day",
      ...(o.limitPrice !== undefined ? { limit_price: String(o.limitPrice) } : {}),
      ...(o.stopPrice !== undefined ? { stop_price: String(o.stopPrice) } : {}),
      client_order_id: o.clientOrderId,
    });
  }

  /** null when the venue has no order with this client id (it never received it). */
  async byClientOrderId(clientOrderId: string): Promise<VenueOrder | null> {
    try {
      return await this.call("GET", `${this.trading}/v2/orders:by_client_order_id?client_order_id=${encodeURIComponent(clientOrderId)}`);
    } catch (e) {
      if (e instanceof AlpacaError && e.status === 404) return null;
      throw e;
    }
  }

  cancel(venueOrderId: string) {
    return this.call("DELETE", `${this.trading}/v2/orders/${encodeURIComponent(venueOrderId)}`);
  }

  async snapshot() {
    const account = await this.call("GET", `${this.trading}/v2/account`);
    const positions = (await this.call("GET", `${this.trading}/v2/positions`)) as Array<{ symbol: string; qty: string; avg_entry_price: string; asset_class?: string }>;
    return {
      connection: {
        provider: "alpaca",
        canTrade: !account.trading_blocked && !account.account_blocked,
        // Alpaca's Trading API keys place orders; moving money needs the Broker API or the dashboard. This is the
        // documented behaviour of the key type, not something probed.
        canWithdraw: false,
        detail: `${this.environment} account ${account.status}; trading_blocked=${account.trading_blocked}; key type: Trading API (cannot transfer funds, per Alpaca's documentation)`,
      },
      snapshot: {
        cash: Number(account.cash),
        equity: Number(account.equity),
        currency: account.currency ?? "USD",
        positions: positions.map((p) => ({ instrumentKey: key(positionSymbol(p)), qty: Number(p.qty), avgPrice: Number(p.avg_entry_price) })),
        raw: bounded(JSON.stringify({ account: { status: account.status, cash: account.cash, equity: account.equity, buying_power: account.buying_power }, positions: positions.length })),
      },
    };
  }
}

/** Alpaca reports crypto positions without the slash ("BTCUSD") although orders use "BTC/USD". */
export const positionSymbol = (p: { symbol: string; asset_class?: string }) => (p.asset_class === "crypto" && !p.symbol.includes("/") && p.symbol.endsWith("USD") ? `${p.symbol.slice(0, -3)}/USD` : p.symbol);

export function parseAlpaca(data: string, receivedAt: number): IngestEvent[] {
  const msgs = JSON.parse(data);
  if (!Array.isArray(msgs)) return [];
  const out: IngestEvent[] = [];
  for (const m of msgs) {
    if (m.T === "error") {
      log("error", "alpaca.stream_error", { code: m.code, message: m.msg });
      continue;
    }
    if (m.T === "q") out.push({ kind: "quote", provider: "alpaca", instrumentKey: key(m.S), stream: "quotes", eventTime: Date.parse(m.t), receivedAt, quote: { bid: m.bp, ask: m.ap, bidSize: m.bs, askSize: m.as }, raw: bounded(JSON.stringify(m)) });
    if (m.T === "t") out.push({ kind: "trade", provider: "alpaca", instrumentKey: key(m.S), stream: "trades", providerEventId: String(m.i), eventTime: Date.parse(m.t), receivedAt, trade: { price: m.p, size: m.s }, raw: bounded(JSON.stringify(m)) });
  }
  return out;
}
