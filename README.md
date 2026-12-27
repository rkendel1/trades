# Trading Engine

A FeltKit application that observes markets in real time, runs versioned strategies, authorizes every order with a
deterministic risk engine, executes in simulation, paper or (separately authorized) live mode, and keeps the
evidence of why each trade happened.

**The market is the input. Strategies produce proposals. Risk authorizes exposure. Execution changes reality. The
evidence records what happened.**

> Status: built and tested. Coinbase and Kraken streaming, the simulation/paper loop, backtests, the risk engine,
> the AppBoundry artifact and its deployment are verified. Alpaca paper execution is written to Alpaca's documented
> API and tested against an in-memory implementation of it, **not yet against Alpaca's servers** (it needs your
> paper keys). No strategy here is claimed to be profitable; with Coinbase's 0.60% taker fee, every one loses money
> on 1-minute bars in the recorded data. See [PLAN.md](PLAN.md) for the design and [FELTKIT-FRICTION.md](FELTKIT-FRICTION.md)
> for what building it on FeltKit was like.

## How it is put together

```
gateway/   a Node process: every network connection and every provider key. Streams market data into the app,
           works orders on external venues, reports what they said.        (npm run gateway)
feltkit/   the application (FeltDB is the authority): ingest pipeline, strategies, risk, orders, portfolio,
           backtests, evidence, AppPort capabilities. No network, no credentials. Builds into an AppBoundry artifact.
shared/    the deterministic engine, pure TypeScript: strategies, risk engine, simulated venue, backtester, metrics.
           The same code runs live, in backtests, in the browser and in the AppBoundry guest.
src/       the web interface: Overview, Markets, Strategies, Trading, Automation, Analytics, Connections, Activity.
```

| Responsibility | Where | Who may act |
|---|---|---|
| Market intelligence | `feltkit/market.ts`, `gateway/` | the `gateway` role writes; everyone reads |
| Strategy development | `shared/strategies.ts`, `feltkit/strategies.ts` | `trader` |
| Backtesting | `shared/backtest.ts`, `feltkit/backtests.ts` | `trader`, `agent` |
| Trade decisions | `shared/runtime.ts` (one step for live and replay) | strategies (proposals only) |
| Risk authorization | `shared/risk.ts`, `feltkit/_pipeline.ts` | nobody can bypass it |
| Order execution | `feltkit/_pipeline.ts` (simulated venue), `feltkit/execution.ts` + `gateway/executor.ts` (external) | approved orders only |
| Positions, P&L | `feltkit/portfolio.ts`, `shared/ledger.ts` | read by all |
| Evidence | the `trail` audit trail, decisions with their inputs, risk verdicts, fills with the quote they used | read by all |

## Run it locally

Node 24 or later (FeltKit is tested on 26).

```bash
npm install
```

```bash
npm run dev
```

The dev server prints the app's URL (default http://localhost:3000), Studio, AppPort and MCP. You are signed in as
Ada (trader, owner, admin). In another terminal, give the gateway its own session and start it:

```bash
npx feltkit session create --id market-gateway --role gateway --type service
```

```bash
FELTKIT_TOKEN=<the token it printed> npm run gateway
```

It streams Coinbase BTC-USD and ETH-USD and Kraken BTC/USD by default (`GATEWAY_SUBSCRIBE` changes that). Then, in
the app: **Automation → Open an account** (simulation), **Strategies → New strategy**, **Run** it on the account.
Strategies decide on each closed 1-minute bar.

History for backtests (one day of 1-minute bars from Coinbase's candles endpoint):

```bash
FELTKIT_TOKEN=<gateway token> npm run gateway -- import coinbase BTC-USD 1440
```

## Modes

| Mode | Capital | Market data | Execution |
|---|---|---|---|
| Simulation (default) | synthetic | live (or replayed in backtests) | the simulated venue inside the app; never an exchange |
| Paper | simulated balances | real time | the simulated venue, or Alpaca paper through the gateway |
| Live | real | real time | a venue, only for an account a person authorized, for at most 24 hours at a time |

Live trading needs **both**: the gateway started with `ALPACA_LIVE=1` and `TRADING_LIVE_ENABLED=1`, and a person
with `trading.live.authorize` running `accounts.authorizelive` (approval required, typed confirmation, a
gateway-verified key that cannot withdraw). No agent, restart, migration or default can turn it on.

## Controls

- **Halt** (`controls.halt`): stops every new order, including authorized orders the gateway has not sent yet.
  It cancels nothing and closes nothing.
- **Cancel all** (`orders.cancelall`): cancels working orders; positions stay.
- **Close positions** (`positions.flatten`): reduce-only market orders by a person; allowed while halted, still
  subject to fresh data.
- **Circuit breakers** (daily loss, drawdown) trip on revaluation and put the account in reduce-only mode.
- **Risk limits** per account (owner only), every change recorded with its reason.

## Data retention

Market ticks stream through; they are not stored. The latest quote per instrument is live state. Live 1-minute bars
are kept 14 days and equity points are downsampled to hourly after 7 days; decisions that acted (with the bars
they used), risk verdicts, orders, fills, positions, rules, backtests and the trail are kept. Details:
`retention.status`, and `feltkit/retention.ts`.

## Agents (AppPort)

The app publishes about 70 capabilities at `/appport` and `/mcp`. Give an agent its own session:

```bash
npx feltkit session create --id analyst --role agent --type agent
```

An agent can read everything, run backtests, dry-run the risk engine (`risk.evaluate`), propose trades for
simulation and paper accounts (every one judged by the risk engine), capture quotes (`market.capture`) and record
recommendations that must cite evidence (`recommendations.record`). It cannot change limits, resume trading,
touch live authorization, or propose for a live account.

## Alpaca paper trading (optional)

Set the gateway's keys from your secret manager (never in a file in this repository):
`ALPACA_KEY_ID`, `ALPACA_SECRET_KEY`. Open a paper account with venue `alpaca` and execution `alpaca`. The gateway
submits authorized orders with the order's client id, reconciles fills from Alpaca's order state, and syncs the
account (cash, positions, key permissions) every 30 seconds.

## Test

```bash
npm test
```

32 tests: the trading loop end to end, retention, external execution (partial fills, restarts, halts, unknown
outcomes, cancels, live gating), risk and controls, backtest determinism and reproduction, live/replay
equivalence, stream normalization from recorded venue messages, reconnection against a real local WebSocket
server, and the same loop inside the AppBoundry artifact (after `npm run build:appboundry`).

## Deploy

```bash
npx feltkit deploy --target appboundry
```

The first time, it signs you in to the AppBoundry portal (approve the code in the browser). This project is linked
to the `trading-engine` application of the `platform` organization (`.appboundry/application.json`, committed; no
secret). The artifact has no network access: point a gateway at the deployed address with a session an operator
issues for the `gateway` role. Check it with `npx feltkit status`.

Locally, the same artifact runs under AppBoundry:

```bash
npx @appport/appboundry run trading-engine.app --feltdb local --accounts operator-sessions
```

## Operations

- Gateway health: `GATEWAY_HEALTH_PORT=3100` serves `GET /health` (503 when a stream is down). Logs are one JSON
  object per line; credential-like fields are always redacted.
- Restart safety: state is in FeltDB; a restarted gateway reconciles every unsettled order with the venue by client
  id before anything else, so an order is never sent twice and a fill is never counted twice.
- Operator desk from a terminal: `DESK_TOKEN=<trader session> node --import tsx scripts/desk.ts status explain`.
