/** Operator desk from the terminal: `DESK_TOKEN=… node --import tsx scripts/desk.ts setup|status [explain]`. */

import { createClient } from "@feltdb/feltkit/client";
import { api } from "../feltkit/_generated/api.js";
const token = process.env.DESK_TOKEN ?? "";
if (!token) throw new Error("DESK_TOKEN: a session for a person with the trader role (npx feltkit session create --id <you> --role trader --type user)");
const c = createClient({ url: process.env.FELTKIT_URL ?? "http://127.0.0.1:3000", session: "bearer", tokens: { get: () => token, set: () => {} } });
const cmd = process.argv[2];
if (cmd === "setup") {
  const accountId = await c.mutation(api.portfolio.createAccount, { name: "Paper Coinbase", mode: "paper", venue: "coinbase", startingCash: 10_000 });
  const m = await c.mutation(api.strategies.create, { name: "BTC fast momentum (pipeline exercise)", kind: "momentum", params: { lookback: 2, threshold: 0.00005, notional: 500 }, instruments: ["coinbase:BTC-USD"], note: "deliberately twitchy: exercises the live loop" });
  const r = await c.mutation(api.strategies.create, { name: "ETH mean reversion", kind: "mean_reversion", params: { period: 10, entryZ: 1, exitZ: 0, notional: 500 }, instruments: ["coinbase:ETH-USD"] });
  console.log(await c.mutation(api.strategies.assign, { revisionId: m.revisionId, accountId }), await c.mutation(api.strategies.assign, { revisionId: r.revisionId, accountId }));
  console.log("account", accountId);
} else {
  const o = await c.query(api.portfolio.overview);
  const st = await c.query(api.retention.status);
  const [acct] = await c.query(api.portfolio.listAccounts);
  const orders = await c.query(api.orders.listOrders, {});
  const props = await c.query(api.orders.listProposals, {});
  const strats = await c.query(api.strategies.list);
  console.log(JSON.stringify({ providers: o.providers, stored: st.stored, account: acct && { cash: acct.cash, equity: acct.equity, positions: acct.positions.map((p) => [p.instrumentKey, p.qty, p.avgPrice]) },
    assignments: strats.flatMap((s) => s.assignments.map((a) => ({ s: s.name, decisions: a.decisions, holds: a.holds, last: a.lastEvaluation && `${a.lastEvaluation.signal}: ${a.lastEvaluation.reason}` }))),
    orders: orders.map((x) => [x.side, x.qty, x.status, x.avgFillPrice]), rejected: props.filter((p) => !p.approved).map((p) => p.reasons[0]) }, null, 1));
  if (process.argv[3] === "explain") { const p = props.find((x) => x.orderId); if (p) console.log((await c.query(api.orders.explain, { proposalId: p.id })).story.join("\n")); }
}
