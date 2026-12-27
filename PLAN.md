# Trading Engine: implementation plan

The plan was written before code, after inspecting the scaffold, the installed FeltKit 0.6.14 docs and
skills, the user's repositories, and the market APIs reachable from the build environment. Each claim
below says where it comes from.

## 1. What exists (evidence)

| Fact | Source |
|---|---|
| `npm create feltkit@latest` (create-feltkit 0.6.14) scaffolds `saaskit` (default), `crew`, `tasks`, `managed` | `--help` output |
| `tasks` is the starter that "builds for AppBoundry"; `saaskit` carries an eve agent that AppBoundry refuses | `--help`, `docs/APPBOUNDRY.md` "What the build refuses" |
| FeltKit wants Node 26+; this environment has Node 22 and 24. The scaffold's 11 tests pass on 24 | `feltkit` warning; `npm test` |
| Functions are transactional; external calls never happen inside a mutation | feltkit-build skill |
| AppBoundry artifacts refuse Node built-ins, `Intl`/`toLocaleString`, `ctx.agent`, `app.agent`, `visibility: "worker"/"service"`, `ctx.unsafe`, providers. Jobs, live queries and `/appport` work | `docs/APPBOUNDRY.md` |
| `app.auditTrail` is the documented event spine: actor, request id, per-subject `seq`, commits with the change | feltkit-build skill, `dist/app.d.ts` |
| `app.integration` attaches **one** credential to one header. Alpaca needs two (`APCA-API-KEY-ID`, `APCA-API-SECRET-KEY`) | `docs/PROVIDERS.md`, `docs/CONNECTIONS.md`; Alpaca client in `rkendel1/trader` |
| An external process can call the app with `createClient({ url, session: "bearer", tokens })` and a `feltkit session create` token | `dist/client/index.d.ts`, `docs/AUTH.md` |
| No Boundry-native trading code exists. `rkendel1/Trader` is a fork of MAHORAGA (MIT, Cloudflare Workers, an LLM decides trades); it is used here only to cross-check Alpaca endpoints | repository search, clone |
| Reachable now, no key: Coinbase Exchange WS + REST (products with real increments, candles), Kraken v2 WS, Gemini WS, Alpaca crypto quotes REST, Kalshi/Polymarket REST | probes on 2026-12-27 |
| Needs a key: Alpaca equities data and paper trading (HTTP 401 without one). Binance.com/testnet: HTTP 451 (geo-blocked) | probes |

## 2. Architecture

```
            ┌─────────────── gateway/ (Node process; the only thing with network + provider keys) ───────────────┐
providers ─►│ adapters (coinbase, kraken, alpaca) → stream manager (reconnect, heartbeat, dedupe, sequence, staleness,│
            │ bounded coalescing queue) → sink ─────────── market.ingest ──────────────┐                          │
            │ executor: claims authorized external orders → submits → reports/reconciles │                          │
            └──────────────────────────────────────────────────────────────────────────┼──────────────────────────┘
                                                                                       ▼
            ┌─────────────── feltkit/ (FeltDB is the authority; AppBoundry-portable) ──────────────────────────────┐
            │ market  → observations, quotes, bars, stream state, provider health                                    │
            │ strategy runtime (shared/) → decision → proposal                                                       │
            │ risk engine (shared/, deterministic, cannot be bypassed) → approved order | rejection with reasons     │
            │ execution: order lifecycle; simulated venue fills internally; external venues via the gateway          │
            │ portfolio: accounts, positions, P&L          evidence: auditTrail chain per decision                   │
            │ AppPort capabilities for people, agents and the gateway, each with its own role                        │
            └────────────────────────────────────────────────────────────────────────────────────────────────────────┘
shared/  pure deterministic engine used by both sides and by tests: one strategy runtime for live and replay
```

Decisions, and why:

1. **Streaming lives outside the app.** A WebSocket cannot be held by a request-scoped transactional function,
   and the artifact has no network. The gateway is an ordinary client of the app's published capabilities, with
   a `gateway` role that can only ingest data and report venue outcomes.
2. **Provider credentials stay in the gateway's environment** (from the host's secret manager). They never reach
   FeltDB, the browser, logs or a model. `app.integration` cannot carry Alpaca's two headers, and inventing a
   workaround in FeltKit's custody is the wrong layer.
3. **Strategy → risk → order runs inside `market.ingest`'s transaction**, as separate modules composed by one
   pipeline. Every step's evidence commits atomically with the observation that caused it, or none of it does.
4. **Orders fill only on a later observation** than the one that produced the decision (latency assumption), in
   the simulated venue and in backtests alike. This removes the decision-quote look-ahead.
5. **The same `shared/` runtime** evaluates live bars and replayed bars. A test proves both produce identical
   decisions from the same data.
6. **No model in the loop.** Agents use AppPort/MCP capabilities: read, backtest, record recommendations that
   cite observation ids, and submit proposals that pass through the same risk engine. No agent role can change
   limits, authorize live trading, or bypass risk. The scaffold's agent runtime is dropped (AppBoundry refuses it).
7. **Live trading is two keys.** The gateway must be started with `TRADING_LIVE_ENABLED=1` and a person holding
   `trading.live.authorize` must authorize one named account (approval-required, typed confirmation, expiry).
   Mode is stored state: a restart, a migration or a recommendation never changes it. Default: simulation.

## 2a. Retention (revised after review: ticks stream, actions persist)

| Tier | What | Stored |
|---|---|---|
| Stream | every quote and trade | never: they flow through `market.ingest` in memory |
| Live state | latest quote per instrument (with its raw message), stream cursors, provider health, the open bar | one record each, overwritten |
| Rolling | closed live 1-minute bars; equity points | bars 14 days; equity per minute 7 days, hourly 365 days (configurable) |
| Evidence | decisions that acted (embedding their input bars), risk verdicts, orders, fills, positions, rules, limits, backtests, recommendations, evidence snapshots, the trail | kept |
| Pinned | imported history datasets | kept with the dataset |

Purge is incremental and bounded (500 records, about once a minute, inside ingest) because an AppBoundry artifact
has no scheduler. `retention.status`, `retention.purge` and `retention.configure` expose it. FeltDB's journal is
bounded at 100,000 operations. Evaluations that hold are counted on the assignment, not stored.

## 3. Scope of the first build (then generalize)

Thin loop first: Coinbase BTC-USD stream → 1-minute bars → momentum strategy → risk evaluation → simulated paper
order → fill from a later quote → position → evidence chain. Then: Kraken stream (second venue, cross-market
signal), the strategy library, backtests over Coinbase historical candles, Alpaca adapter (equities + crypto
data, paper execution), UI, AppBoundry build.

Asset classes beyond crypto and equities (FX, futures, options, prediction markets, fixed income) get the
instrument model fields they need (contract size, expiry, settlement, session calendar), not adapters. Adapters
are added later as packages without engine changes.

## 4. What can and cannot be verified here

- **Verifiable:** real Coinbase/Kraken streaming and persistence, reconnection (forced disconnects), staleness
  rejection, the full simulated/paper loop on live data, backtests, risk rejections, restart recovery,
  AppPort discovery, the AppBoundry build.
- **Not verifiable without the user's keys:** Alpaca paper order submission and reconciliation against Alpaca's
  servers. The adapter is written to Alpaca's documented contract and tested against recorded responses; it
  is reported as **unverified against the live sandbox** until a run with real paper keys.
- **Not claimed:** that any strategy is profitable, or that live trading works.
