import { useState } from "react";
import { useQueryState } from "@feltdb/feltkit/react";
import { api } from "../../feltkit/_generated/api";
import { Empty, LineChart, money, More, num, Page, pct, PnL, Section, Stat } from "../ui";

export function Analytics() {
  const accounts = useQueryState(api.portfolio.listAccounts).data ?? [];
  const [accountId, setAccountId] = useState<string>("");
  const id = accountId || accounts[0]?.id;
  const curve = useQueryState(api.portfolio.equityCurve, id ? { accountId: id, limit: 5000 } : "skip").data ?? [];
  const fills = useQueryState(api.orders.listFills, id ? { accountId: id, limit: 1000 } : "skip").data ?? [];
  const positions = useQueryState(api.portfolio.listPositions, id ? { accountId: id, includeFlat: true } : "skip").data ?? [];
  const proposals = useQueryState(api.orders.listProposals, id ? { accountId: id, limit: 500 } : "skip").data ?? [];
  const backtests = useQueryState(api.backtests.list, {}).data ?? [];
  const usage = useQueryState(api.research.usageSummary, { days: 14 }).data ?? [];
  const account = accounts.find((a) => a.id === id);

  let peak = -Infinity;
  const drawdown = curve.map((v) => {
    peak = Math.max(peak, v.equity);
    return { t: v.t, v: peak > 0 ? -(1 - v.equity / peak) : 0 };
  });
  const maxDd = Math.min(0, ...drawdown.map((d) => d.v));
  const realized = positions.reduce((s, p) => s + p.realizedPnl, 0);
  const unrealized = positions.reduce((s, p) => s + p.qty * (p.mark - p.avgPrice), 0);
  const fees = fills.reduce((s, f) => s + f.fee, 0);
  const notional = fills.reduce((s, f) => s + f.qty * f.price, 0);
  const makers = fills.filter((f) => f.liquidity === "maker").length;
  const rejected = proposals.filter((p) => !p.approved);
  const reasons = new Map<string, number>();
  for (const p of rejected) for (const c of p.checks.filter((c) => !c.passed)) reasons.set(c.rule, (reasons.get(c.rule) ?? 0) + 1);

  return (
    <Page
      title="Analytics"
      outcome={account ? `${account.name}: ${account.equity >= account.startingCash ? "up" : "down"} ${money(Math.abs(account.equity - account.startingCash))} (${pct(account.equity / account.startingCash - 1)}) since it opened, after ${money(fees)} in fees.` : "No accounts yet: performance appears once one trades."}
      action={accounts.length > 1 && <select value={id} onChange={(e) => setAccountId(e.target.value)} aria-label="Account">{accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</select>}
    >
      {account && (
        <>
          <div className="stats">
            <Stat label="Realized P&L" value={<PnL value={realized} />} sub="fees included" />
            <Stat label="Unrealized P&L" value={<PnL value={unrealized} />} sub="at the latest mid" />
            <Stat label="Max drawdown" value={pct(-maxDd)} sub="from the equity points shown" />
            <Stat label="Fees" value={money(fees)} sub={`${fills.length} fills · ${notional ? ((fees / notional) * 10_000).toFixed(1) : "–"} bps of traded value`} />
          </div>
          <Section title="Equity">
            <LineChart points={curve.map((v) => ({ t: v.t, v: v.equity }))} label="Equity" format={(v) => money(v)} baseline={account.startingCash} />
          </Section>
          <Section title="Drawdown" hint="Distance below the highest equity so far.">
            <LineChart points={drawdown} label="Drawdown" format={(v) => pct(v)} baseline={0} height={160} />
          </Section>
          <div className="grid2">
            <Section title="Execution quality">
              <table className="table compact"><tbody>
                <tr><td>Fills</td><td className="r num">{fills.length}</td></tr>
                <tr><td>Maker / taker</td><td className="r num">{makers} / {fills.length - makers}</td></tr>
                <tr><td>Traded value</td><td className="r num">{money(notional)}</td></tr>
                <tr><td>Average fill size</td><td className="r num">{fills.length ? num(fills.reduce((s, f) => s + f.qty, 0) / fills.length, 6) : "–"}</td></tr>
                <tr><td>Proposals approved</td><td className="r num">{proposals.length - rejected.length} of {proposals.length}</td></tr>
              </tbody></table>
            </Section>
            <Section title="Why proposals were rejected">
              {!reasons.size ? <Empty>No rejections.</Empty> : <table className="table compact"><tbody>{[...reasons].sort((a, b) => b[1] - a[1]).map(([r, n]) => <tr key={r}><td>{r}</td><td className="r num">{n}</td></tr>)}</tbody></table>}
            </Section>
          </div>
        </>
      )}
      <Section title="Strategy comparison (backtests)" hint="Only backtests on the same dataset compare directly.">
        {!backtests.length ? <Empty>No backtests yet.</Empty> : (
          <table className="table">
            <thead><tr><th>Backtest</th><th className="r">Return</th><th className="r">Max DD</th><th className="r">Sharpe</th><th className="r">Win rate</th><th className="r">Trades</th><th className="r">Fees</th></tr></thead>
            <tbody>{backtests.map((b) => { const m = b.metrics as Record<string, number>; return <tr key={b.id}><td>{b.name}<div className="muted small mono">dataset {b.datasetFingerprint.slice(0, 10)}</div></td><td className="r num">{pct(m.totalReturn)}</td><td className="r num">{pct(m.maxDrawdown)}</td><td className="r num">{Number(m.sharpe).toFixed(2)}</td><td className="r num">{pct(m.winRate, 0)}</td><td className="r num">{m.trades}</td><td className="r num">{money(m.fees)}</td></tr>; })}</tbody>
          </table>
        )}
      </Section>
      <More summary="Usage (what any future packaging would be based on)">
        {!usage.length ? <Empty>No usage recorded yet.</Empty> : (
          <table className="table compact">
            <thead><tr><th>Day (UTC)</th><th>Metrics</th></tr></thead>
            <tbody>{usage.map((u) => <tr key={u.day}><td>{u.day}</td><td className="small mono">{Object.entries(u.metrics).map(([k, v]) => `${k} ${v}`).join(" · ")}</td></tr>)}</tbody>
          </table>
        )}
      </More>
    </Page>
  );
}
