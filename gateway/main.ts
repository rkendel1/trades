/**
 * The market gateway: every network connection and every provider credential of the trading engine.
 *
 *   npm run gateway                                  stream the configured instruments into the app
 *   npm run gateway -- import coinbase BTC-USD 1440  import the last 1,440 one-minute bars
 *   npm run gateway -- discover kraken BTC/USD       print instruments as the venue describes them
 *
 * Environment:
 *   FELTKIT_URL          the app (default http://127.0.0.1:3000)
 *   FELTKIT_TOKEN        a session with the gateway role (npx feltkit session create --role gateway --type service)
 *   GATEWAY_SUBSCRIBE    comma-separated <provider>:<symbol> (default coinbase:BTC-USD,coinbase:ETH-USD,kraken:BTC/USD)
 *   GATEWAY_HEALTH_PORT  serve GET /health on this port (optional)
 *   ALPACA_KEY_ID / ALPACA_SECRET_KEY   Alpaca paper keys (optional; enables Alpaca data and paper execution)
 *   ALPACA_LIVE=1 + TRADING_LIVE_ENABLED=1   point Alpaca at live trading (both required; off by default)
 */
import { createServer } from "node:http";
import { createClient } from "@feltdb/feltkit/client";
import { api } from "../feltkit/_generated/api.js";
import type { MarketDataAdapter, StreamHandle } from "./adapter.js";
import { AlpacaAdapter, alpacaConfigFromEnv } from "./adapters/alpaca.js";
import { CoinbaseAdapter } from "./adapters/coinbase.js";
import { KrakenAdapter } from "./adapters/kraken.js";
import { executeOnce, syncAccounts } from "./executor.js";
import { log } from "./log.js";
import { IngestSink } from "./sink.js";

const url = process.env.FELTKIT_URL ?? "http://127.0.0.1:3000";
const token = process.env.FELTKIT_TOKEN;
const gatewayId = process.env.GATEWAY_ID ?? "gateway-1";

export function makeClient(u = url, t = token) {
  if (!t) throw new Error("FELTKIT_TOKEN is not set: create one with `npx feltkit session create --id market-gateway --role gateway --type service`");
  return createClient({ url: u, session: "bearer", tokens: { get: () => t, set: () => {} } });
}

export function adapters(): Record<string, MarketDataAdapter> {
  return { coinbase: new CoinbaseAdapter(), kraken: new KrakenAdapter(), alpaca: new AlpacaAdapter(alpacaConfigFromEnv()) };
}

function parseSubscriptions(spec: string) {
  const by = new Map<string, string[]>();
  for (const item of spec.split(",").map((x) => x.trim()).filter(Boolean)) {
    const i = item.indexOf(":");
    const [provider, symbol] = [item.slice(0, i), item.slice(i + 1)];
    by.set(provider, [...(by.get(provider) ?? []), symbol]);
  }
  return by;
}

async function importHistory(provider: string, symbol: string, minutes: number) {
  const client = makeClient();
  const a = adapters()[provider];
  if (!a?.history) throw new Error(`${provider} has no history capability`);
  const [ins] = await a.discover([symbol]);
  if (!ins) throw new Error(`${provider} does not list ${symbol}`);
  await client.mutation(api.market.upsertInstruments, { instruments: [ins] });
  const to = Math.floor(Date.now() / 60_000) * 60_000;
  const from = to - minutes * 60_000;
  const bars = await a.history(symbol, 60_000, from, to);
  const dataset = `${provider}:${symbol}:1m`;
  let inserted = 0;
  for (let i = 0; i < bars.length; i += 1000) {
    const r = await client.mutation(api.market.importBars, { dataset, instrumentKey: ins.key, interval: 60_000, provider, endpoint: a.historyEndpoint ?? provider, bars: bars.slice(i, i + 1000) });
    inserted += r.inserted;
  }
  log("info", "history.imported", { provider, symbol, fetched: bars.length, inserted, from: new Date(from).toISOString(), to: new Date(to).toISOString() });
}

async function run() {
  const client = makeClient();
  const all = adapters();
  const subs = parseSubscriptions(process.env.GATEWAY_SUBSCRIBE ?? "coinbase:BTC-USD,coinbase:ETH-USD,kraken:BTC/USD");
  const sink = new IngestSink((events) => client.mutation(api.market.ingest, { gateway: gatewayId, events: events as never }));
  const handles = new Map<string, StreamHandle>();

  for (const [name, symbols] of subs) {
    const a = all[name];
    if (!a) {
      log("error", "gateway.unknown_provider", { provider: name });
      continue;
    }
    const caps = a.capabilities();
    if (!caps.live) {
      await client.mutation(api.market.reportProvider, { name, displayName: a.displayName, environment: a.environment, assetClasses: a.assetClasses, capabilities: caps, health: "disconnected", detail: "not configured: this adapter declares no live capability (see its credentials)", streams: 0, reconnects: 0 });
      log("warn", "gateway.provider_unavailable", { provider: name });
      continue;
    }
    const instruments = await a.discover(symbols);
    const missing = symbols.filter((s) => !instruments.some((i) => i.symbol === s));
    if (missing.length) log("warn", "gateway.unknown_symbols", { provider: name, missing });
    await client.mutation(api.market.upsertInstruments, { instruments });
    await client.mutation(api.market.reportProvider, { name, displayName: a.displayName, environment: a.environment, assetClasses: a.assetClasses, capabilities: caps, health: "unknown", detail: "connecting", streams: 1, reconnects: 0 });
    handles.set(name, a.stream(instruments.map((i) => i.symbol), (events) => sink.push(events)));
    log("info", "gateway.streaming", { provider: name, symbols: instruments.map((i) => i.symbol) });
  }
  sink.start();

  // Provider health, as observed here: connected and hearing from it, connected but silent, or not connected.
  const health = setInterval(async () => {
    for (const [name, h] of handles) {
      const s = h.stats();
      const a = all[name];
      const last = Math.max(s.lastMessageAt ?? 0, s.lastHeartbeatAt ?? 0);
      const state = !s.connected ? "disconnected" : Date.now() - last > 15_000 ? "degraded" : "connected";
      try {
        await client.mutation(api.market.reportProvider, { name, displayName: a.displayName, environment: a.environment, assetClasses: a.assetClasses, capabilities: a.capabilities(), health: state, detail: s.detail, streams: 1, reconnects: s.reconnects, ...(s.lastHeartbeatAt ? { heartbeatAt: s.lastHeartbeatAt } : {}) });
      } catch (e) {
        log("warn", "gateway.health_report_failed", { provider: name, error: (e as Error).message });
      }
    }
    log("info", "gateway.stats", { sink: { ...sink.stats, lastResult: undefined }, last: sink.stats.lastResult });
  }, 10_000);

  // External execution: only when a venue is configured.
  const alpaca = all.alpaca as AlpacaAdapter;
  let execTimer: ReturnType<typeof setInterval> | null = null;
  let syncTimer: ReturnType<typeof setInterval> | null = null;
  if (alpaca.configured) {
    await client.mutation(api.market.reportProvider, { name: "alpaca", displayName: alpaca.displayName, environment: alpaca.environment, assetClasses: alpaca.assetClasses, capabilities: alpaca.capabilities(), health: "unknown", detail: "execution enabled", streams: handles.has("alpaca") ? 1 : 0, reconnects: 0 });
    let busy = false;
    execTimer = setInterval(async () => {
      if (busy) return;
      busy = true;
      try {
        const r = await executeOnce(client, alpaca);
        if (r.submitted || r.cancelled) log("info", "execution.cycle", r);
      } catch (e) {
        log("error", "execution.cycle_failed", { error: (e as Error).message });
      } finally {
        busy = false;
      }
    }, 2_000);
    syncTimer = setInterval(() => syncAccounts(client, alpaca).catch((e) => log("error", "execution.sync_failed", { error: (e as Error).message })), 30_000);
    void syncAccounts(client, alpaca).catch((e) => log("error", "execution.sync_failed", { error: (e as Error).message }));
  } else {
    log("info", "execution.disabled", { reason: "no external venue configured (ALPACA_KEY_ID / ALPACA_SECRET_KEY unset); internal simulated execution runs inside the app" });
  }

  const port = Number(process.env.GATEWAY_HEALTH_PORT ?? 0);
  const server = port
    ? createServer((req, res) => {
        const body = { gateway: gatewayId, providers: Object.fromEntries([...handles].map(([n, h]) => [n, h.stats()])), sink: { ...sink.stats, lastResult: undefined }, execution: alpaca.configured ? alpaca.environment : "disabled" };
        const healthy = [...handles.values()].every((h) => h.stats().connected);
        res.writeHead(req.url === "/health" ? (healthy ? 200 : 503) : 404, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      }).listen(port)
    : null;

  const shutdown = async (signal: string) => {
    log("info", "gateway.stopping", { signal });
    clearInterval(health);
    if (execTimer) clearInterval(execTimer);
    if (syncTimer) clearInterval(syncTimer);
    for (const h of handles.values()) h.close();
    await sink.stop();
    server?.close();
    log("info", "gateway.stopped", { sent: sink.stats.sent });
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

const [cmd, ...rest] = process.argv.slice(2);
if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("gateway/main.ts")) {
  const main = cmd === "import" ? importHistory(rest[0], rest[1], Number(rest[2] ?? 1440)) : cmd === "discover" ? adapters()[rest[0]].discover(rest.slice(1).length ? rest.slice(1) : undefined).then((x) => console.log(JSON.stringify(x, null, 2))) : run();
  main.catch((e) => {
    log("error", "gateway.failed", { error: (e as Error).message });
    process.exit(1);
  });
}
