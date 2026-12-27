import { useMutation, useQueryState } from "@feltdb/feltkit/react";
import { api } from "../../feltkit/_generated/api";
import type { Perms, Screen } from "../App";
import { ago, Empty, LineChart, money, Page, Pill, PnL, price, qty, Section, Stat, useNow, useRun } from "../ui";

export function Overview({ go, perms }: { go: (s: Screen) => void; perms: Perms }) {
  const now = useNow();
  const o = useQueryState(api.portfolio.overview).data;
  const accounts = useQueryState(api.portfolio.listAccounts).data ?? [];
  const quotes = useQueryState(api.market.listQuotes).data;
  const strategies = useQueryState(api.strategies.list).data ?? [];
  const first = accounts.find((a) => a.mode !== "live") ?? accounts[0];
  const curve = useQueryState(api.portfolio.equityCurve, first ? { accountId: first.id, limit: 600 } : "skip").data ?? [];
  const halt = useMutation(api.orders.halt);
  const { run, busy } = useRun();

  if (!o) return <Page title="Overview" outcome="Loading the desk…" />;
  const usd = o.byCurrency.find((c) => c.currency === "USD");
  const running = strategies.flatMap((s) => s.assignments.filter((a) => a.status === "active").map((a) => ({ s, a })));
  const staleAfter = quotes?.staleAfterMs ?? 5000;
  const unhealthy = o.providers.filter((p) => p.health !== "connected");
  const modes = Object.entries(o.byMode).filter(([, n]) => n > 0).map(([m, n]) => `${n} ${m}`).join(", ");

  const outcome = o.halted
    ? `Trading is halted (${o.haltReason ?? "no reason given"}). Positions are held as they are; no new orders go out.`
    : !o.accounts
      ? "No accounts yet. Open a simulation account to start: it trades synthetic capital on live market data."
      : `${running.length} strateg${running.length === 1 ? "y is" : "ies are"} running across ${modes} account${o.accounts === 1 ? "" : "s"}. Today: ${usd ? (usd.dayPnl >= 0 ? "up " : "down ") + money(Math.abs(usd.dayPnl)) : "no change"}.`;

  return (
    <Page
      title="Overview"
      tone={o.halted ? "danger" : unhealthy.length ? "warn" : "ok"}
      outcome={outcome}
      action={
        !o.accounts ? (
          <button onClick={() => go("automation")}>Open an account</button>
        ) : !o.halted && perms("controls.halt") ? (
          <button className="danger" disabled={busy} onClick={() => { const reason = prompt("Halt all trading now. Why?"); if (reason) void run(() => halt({ reason }), "Trading halted: no new orders will be accepted."); }}>
            Halt trading
          </button>
        ) : (
          <button className="secondary" onClick={() => go("automation")}>Go to Automation</button>
        )
      }
    >
      <div className="stats">
        <Stat label="Portfolio value" value={money(usd?.equity)} sub={`${o.accounts} account${o.accounts === 1 ? "" : "s"} · cash ${money(usd?.cash)}`} />
        <Stat label="Today" value={<PnL value={usd?.dayPnl ?? 0} />} sub="since 00:00 UTC" />
        <Stat label="Running strategies" value={String(o.activeAssignments)} sub={`${o.openPositions} open position${o.openPositions === 1 ? "" : "s"}, ${o.openOrders} open order${o.openOrders === 1 ? "" : "s"}`} />
        <Stat label="System health" value={unhealthy.length ? `${unhealthy.length} issue${unhealthy.length === 1 ? "" : "s"}` : o.providers.length ? "All feeds live" : "No feeds"} tone={unhealthy.length ? "warn" : undefined} sub={o.trippedBreakers.length ? `${o.trippedBreakers.length} breaker${o.trippedBreakers.length === 1 ? "" : "s"} tripped` : "No breakers tripped"} />
      </div>
      <p className="hint">{o.note}</p>

      {first && (
        <Section title={`Equity · ${first.name}`} hint={`${first.mode} account on ${first.venue}. One point per closed minute while it trades.`}>
          <LineChart points={curve.map((v) => ({ t: v.t, v: v.equity }))} label="Equity" format={(v) => money(v)} baseline={first.startingCash} />
        </Section>
      )}

      <div className="grid2">
        <Section title="Market conditions" hint="Latest quote per instrument. A quote older than a few seconds is stale and never used for a decision.">
          {!quotes?.quotes.length ? (
            <Empty>No market data yet. Start the gateway (README: Run).</Empty>
          ) : (
            <table className="table">
              <thead><tr><th>Instrument</th><th className="r">Bid</th><th className="r">Ask</th><th>As of</th></tr></thead>
              <tbody>
                {quotes.quotes.map((q) => {
                  const stale = now - q.eventTime > staleAfter;
                  return (
                    <tr key={q.id}>
                      <td>{q.instrumentKey}</td>
                      <td className="r num">{price(q.bid)}</td>
                      <td className="r num">{price(q.ask)}</td>
                      <td>{stale ? <Pill tone="warn">stale · {ago(q.eventTime, now)}</Pill> : <Pill tone="ok">{ago(q.eventTime, now)}</Pill>}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </Section>
        <Section title="Live positions">
          {!accounts.some((a) => a.positions.length) ? (
            <Empty>No open positions.</Empty>
          ) : (
            <table className="table">
              <thead><tr><th>Account</th><th>Instrument</th><th className="r">Qty</th><th className="r">Unrealized</th></tr></thead>
              <tbody>
                {accounts.flatMap((a) => a.positions.map((p) => (
                  <tr key={p.id}><td>{a.name}</td><td>{p.instrumentKey}</td><td className="r num">{qty(p.qty)}</td><td className="r num"><PnL value={p.qty * (p.mark - p.avgPrice)} /></td></tr>
                )))}
              </tbody>
            </table>
          )}
        </Section>
      </div>

      <div className="grid2">
        <Section title="Active strategies">
          {!running.length ? <Empty>No strategy is running. <a href="#/strategies">Strategies</a> creates and assigns one.</Empty> : (
            <ul className="list">
              {running.map(({ s, a }) => (
                <li key={a.id}>
                  <strong>{s.name}</strong> <span className="muted">· {accounts.find((x) => x.id === a.accountId)?.name}</span>
                  <div className="muted small">{a.lastEvaluation ? `${a.lastEvaluation.signal}: ${a.lastEvaluation.reason} (${ago(a.lastEvaluation.at, now)})` : "waiting for its first closed bar"} · {a.decisions} acted, {a.holds} held</div>
                </li>
              ))}
            </ul>
          )}
        </Section>
        <Section title="Feeds">
          {!o.providers.length ? <Empty>No provider has reported yet.</Empty> : (
            <ul className="list">
              {o.providers.map((p) => (
                <li key={p.name}>
                  <Pill tone={p.health === "connected" ? "ok" : p.health === "degraded" ? "warn" : "danger"}>{p.health}</Pill> <strong>{p.name}</strong>{" "}
                  <span className="muted small">last event {ago(p.lastEventAt, now)}</span>
                </li>
              ))}
              {o.trippedBreakers.map((b) => (
                <li key={b.account + b.name}><Pill tone="danger">breaker</Pill> {b.account}: {b.name} {b.reason && <span className="muted small">({b.reason})</span>}</li>
              ))}
            </ul>
          )}
        </Section>
      </div>
    </Page>
  );
}
