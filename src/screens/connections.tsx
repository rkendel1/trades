import { useQueryState } from "@feltdb/feltkit/react";
import { api } from "../../feltkit/_generated/api";
import { ago, Empty, More, Page, Pill, Section, time, useNow } from "../ui";

const CAPS = ["marketDiscovery", "instrumentDiscovery", "historical", "live", "trades", "orderBook", "quotes", "balances", "positions", "submit", "cancel", "orderStatus", "executions"];

export function Connections() {
  const now = useNow();
  const providers = useQueryState(api.market.listProviders).data ?? [];
  const streams = useQueryState(api.market.listStreams).data ?? [];
  const datasets = useQueryState(api.market.listDatasets).data ?? [];
  const accounts = useQueryState(api.portfolio.listAccounts).data ?? [];
  const down = providers.filter((p) => p.health !== "connected");
  const external = accounts.filter((a) => a.execution !== "internal");
  return (
    <Page
      title="Connections"
      tone={down.length ? "warn" : "ok"}
      outcome={!providers.length ? "No provider has connected yet. The gateway connects to venues and reports here." : down.length ? `${down.length} of ${providers.length} providers need attention: ${down.map((p) => `${p.name} (${p.health})`).join(", ")}.` : `All ${providers.length} providers are connected and streaming.`}
    >
      <Section title="Providers" hint="What each adapter says it can actually do, given its configuration. Nothing is assumed beyond this.">
        {!providers.length ? <Empty>Start the gateway: `npm run gateway` (README).</Empty> : (
          <div className="table-scroll">
            <table className="table compact caps">
              <thead><tr><th>Provider</th><th>Health</th><th>Last event</th><th className="r">Reconnects</th>{CAPS.map((c) => <th key={c} className="c" title={c}>{c.replace(/([A-Z])/g, " $1").toLowerCase()}</th>)}</tr></thead>
              <tbody>
                {providers.map((p) => (
                  <tr key={p.id}>
                    <td><strong>{p.name}</strong><div className="muted small">{p.displayName} · {p.environment}</div></td>
                    <td><Pill tone={p.health === "connected" ? "ok" : p.health === "degraded" ? "warn" : "danger"} title={p.detail}>{p.health}</Pill></td>
                    <td className="small">{ago(p.lastEventAt, now)}</td>
                    <td className="r num">{p.reconnects}</td>
                    {CAPS.map((c) => <td key={c} className="c" aria-label={p.capabilities[c] ? "yes" : "no"}>{p.capabilities[c] ? "✓" : "·"}</td>)}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Section>
      <Section title="Subscriptions" hint="Per stream: events taken, duplicates dropped, sequence gaps and out-of-order events.">
        {!streams.length ? <Empty>No streams yet.</Empty> : (
          <table className="table compact">
            <thead><tr><th>Stream</th><th className="r">Events</th><th className="r">Duplicates</th><th className="r">Gaps</th><th className="r">Out of order</th><th>Last venue time</th></tr></thead>
            <tbody>{streams.map((s) => <tr key={s.id}><td>{s.provider} · {s.stream} · {s.instrumentKey}</td><td className="r num">{s.events}</td><td className="r num">{s.duplicates}</td><td className="r num">{s.gaps}</td><td className="r num">{s.outOfOrder}</td><td className="small">{ago(s.lastEventTime, now)}</td></tr>)}</tbody>
          </table>
        )}
      </Section>
      <Section title="Exchange accounts" hint="Keys are held by the gateway's host, never by this application or your browser. What is shown is what the gateway verified.">
        {!external.length ? <Empty>No account executes on an external venue. Paper trading with Alpaca: set ALPACA_KEY_ID and ALPACA_SECRET_KEY for the gateway (README), then open a paper account with Alpaca execution.</Empty> : (
          <table className="table compact">
            <thead><tr><th>Account</th><th>Mode</th><th>Key</th><th>Verified</th></tr></thead>
            <tbody>{external.map((a) => <tr key={a.id}><td>{a.name}</td><td>{a.mode}</td><td>{a.connection ? <>{a.connection.canTrade ? <Pill tone="ok">can trade</Pill> : <Pill tone="warn">cannot trade</Pill>} {a.connection.canWithdraw ? <Pill tone="danger">can withdraw</Pill> : <Pill tone="ok">cannot withdraw</Pill>}</> : <Pill tone="warn">not verified</Pill>}</td><td className="small">{a.connection ? `${time(a.connection.verifiedAt)}: ${a.connection.detail}` : "–"}</td></tr>)}</tbody>
          </table>
        )}
      </Section>
      <More summary={`Historical datasets (${datasets.length})`}>
        {!datasets.length ? <Empty>None imported. `npm run gateway -- import coinbase BTC-USD 1440` imports a day of 1-minute bars.</Empty> : (
          <table className="table compact">
            <thead><tr><th>Dataset</th><th>Range</th><th className="r">Bars</th><th>Source</th></tr></thead>
            <tbody>{datasets.map((d) => <tr key={d.id}><td>{d.name}</td><td className="small">{time(d.from)} → {time(d.to)}</td><td className="r num">{d.count}</td><td className="small mono">{d.endpoint}</td></tr>)}</tbody>
          </table>
        )}
      </More>
    </Page>
  );
}
