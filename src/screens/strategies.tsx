import { useState } from "react";
import { useMutation, useQueryState } from "@feltdb/feltkit/react";
import { api } from "../../feltkit/_generated/api";
import type { Perms, Screen } from "../App";
import { ago, Empty, Json, LineChart, money, More, Page, Pill, pct, Section, Stat, time, useNow, useRun } from "../ui";

export function Strategies({ perms, go }: { perms: Perms; go: (s: Screen) => void }) {
  const now = useNow();
  const catalog = useQueryState(api.strategies.catalog).data ?? [];
  const list = useQueryState(api.strategies.list).data ?? [];
  const accounts = useQueryState(api.portfolio.listAccounts).data ?? [];
  const [creating, setCreating] = useState(false);
  const running = list.reduce((n, s) => n + s.assignments.filter((a) => a.status === "active").length, 0);
  return (
    <Page
      title="Strategies"
      outcome={list.length ? `${list.length} strateg${list.length === 1 ? "y" : "ies"}, ${running} running. Each runs a fixed revision; every proposal it makes still passes the risk engine.` : "No strategies yet. Pick one from the catalog, backtest it, then run it on a simulation account."}
      action={perms("strategies.write") && <button onClick={() => setCreating((v) => !v)}>{creating ? "Close" : "New strategy"}</button>}
    >
      {creating && <CreateStrategy catalog={catalog} onDone={() => setCreating(false)} />}
      {!list.length ? null : list.map((s) => <StrategyCard key={s.id} s={s} accounts={accounts} perms={perms} now={now} />)}
      <Backtests perms={perms} />
      <Section title="Catalog" hint="Strategy capabilities, not promises of profit. Each states its logic and where it fails.">
        {catalog.map((k) => (
          <More key={k.kind} summary={<><strong>{k.name}</strong> <span className="muted small">{k.kind}@{k.version}</span> · {k.description}</>}>
            <dl className="dl">
              <dt>Instruments</dt><dd>{k.instruments.describe}</dd>
              <dt>Entry</dt><dd>{k.entry}</dd>
              <dt>Exit</dt><dd>{k.exit}</dd>
              <dt>Sizing</dt><dd>{k.sizing}</dd>
              <dt>Risk</dt><dd>{k.risk}</dd>
              <dt>Known limitations</dt><dd>{k.limitations.join("; ")}</dd>
              <dt>Parameters</dt><dd>{k.params.map((p) => `${p.name} (${p.type}${p.min !== undefined ? `, ${p.min}–${p.max}` : ""}, default ${JSON.stringify(p.default)}): ${p.description}`).join(" · ")}</dd>
            </dl>
          </More>
        ))}
      </Section>
    </Page>
  );
}

function CreateStrategy({ catalog, onDone }: { catalog: Array<{ kind: string; name: string; params: Array<{ name: string; default: unknown }>; instruments: { min: number; max: number; describe: string } }>; onDone: () => void }) {
  const instruments = useQueryState(api.market.listInstruments, {}).data ?? [];
  const create = useMutation(api.strategies.create);
  const { run, busy } = useRun();
  const [kind, setKind] = useState(catalog[0]?.kind ?? "momentum");
  const def = catalog.find((k) => k.kind === kind);
  const [name, setName] = useState("");
  const [chosen, setChosen] = useState<string[]>([]);
  const [params, setParams] = useState("");
  const defaults = def ? JSON.stringify(Object.fromEntries(def.params.map((p) => [p.name, p.default])), null, 2) : "{}";
  return (
    <Section title="New strategy">
      <form className="form" onSubmit={(e) => {
        e.preventDefault();
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(params || defaults);
        } catch {
          alert("Parameters must be JSON.");
          return;
        }
        void run(() => create({ name, kind, instruments: chosen, params: parsed }), "Strategy created: backtest it, then assign it to an account.").then((r) => r && onDone());
      }}>
        <label>Name<input required value={name} onChange={(e) => setName(e.target.value)} placeholder="BTC momentum" /></label>
        <label>Kind<select value={kind} onChange={(e) => { setKind(e.target.value); setParams(""); }}>{catalog.map((k) => <option key={k.kind} value={k.kind}>{k.name}</option>)}</select></label>
        <label>Instruments <span className="muted small">({def?.instruments.describe})</span>
          <select multiple size={Math.min(6, Math.max(2, instruments.length))} value={chosen} onChange={(e) => setChosen([...e.target.selectedOptions].map((o) => o.value))}>
            {instruments.map((i) => <option key={i.key} value={i.key}>{i.key}</option>)}
          </select>
        </label>
        <label>Parameters (JSON)<textarea rows={6} value={params || defaults} onChange={(e) => setParams(e.target.value)} spellCheck={false} /></label>
        <div className="row"><button disabled={busy || !name || !chosen.length}>Create</button></div>
      </form>
    </Section>
  );
}

type StrategyRow = NonNullable<ReturnType<typeof useQueryState<typeof api.strategies.list>>["data"]>[number];
type AccountRow = NonNullable<ReturnType<typeof useQueryState<typeof api.portfolio.listAccounts>>["data"]>[number];

function StrategyCard({ s, accounts, perms, now }: { s: StrategyRow; accounts: AccountRow[]; perms: Perms; now: number }) {
  const rev = s.revisions[s.revisions.length - 1];
  const backtest = useMutation(api.backtests.run);
  const assign = useMutation(api.strategies.assign);
  const setStatus = useMutation(api.strategies.setStatus);
  const revise = useMutation(api.strategies.revise);
  const { run, busy } = useRun();
  const [account, setAccount] = useState("");
  const [editing, setEditing] = useState<string | null>(null);
  const eligible = accounts.filter((a) => a.mode !== "live");
  return (
    <Section title={s.name} aside={<span className="muted small">{s.kind} · revision {s.currentRevision}</span>} hint={s.description}>
      <div className="row wrap">
        {perms("backtests.run") && <button className="secondary" disabled={busy} onClick={() => void run(() => backtest({ revisionId: rev.id }), "Backtest finished: see Backtests below.")}>Backtest revision {rev.revision}</button>}
        {perms("strategies.write") && (
          <>
            <select value={account} onChange={(e) => setAccount(e.target.value)} aria-label="Account to run on">
              <option value="">Run on account…</option>
              {eligible.map((a) => <option key={a.id} value={a.id}>{a.name} ({a.mode}, {a.venue})</option>)}
            </select>
            <button disabled={busy || !account} onClick={() => void run(() => assign({ revisionId: rev.id, accountId: account }), "Running. It decides on each closed bar.")}>Run</button>
            <button className="ghost" onClick={() => setEditing(editing === null ? JSON.stringify(rev.params, null, 2) : null)}>{editing === null ? "Change parameters" : "Cancel"}</button>
          </>
        )}
      </div>
      {editing !== null && (
        <form className="form" onSubmit={(e) => {
          e.preventDefault();
          const note = prompt("What changes, and why? (kept with the revision)");
          if (!note) return;
          void run(() => revise({ strategyId: s.id, params: JSON.parse(editing), note }), "New revision created. Running assignments keep their revision.").then(() => setEditing(null));
        }}>
          <textarea rows={6} value={editing} onChange={(e) => setEditing(e.target.value)} spellCheck={false} />
          <div className="row"><button disabled={busy}>Save as revision {rev.revision + 1}</button></div>
        </form>
      )}
      {s.assignments.length > 0 && (
        <table className="table">
          <thead><tr><th>Account</th><th>Revision</th><th>Status</th><th>Last evaluation</th><th className="r">Acted / held</th><th /></tr></thead>
          <tbody>
            {s.assignments.map((a) => (
              <tr key={a.id}>
                <td>{accounts.find((x) => x.id === a.accountId)?.name ?? a.accountId}</td>
                <td>{s.revisions.find((r) => r.id === a.revisionId)?.revision}</td>
                <td><Pill tone={a.status === "active" ? "ok" : a.status === "paused" ? "warn" : "neutral"}>{a.status}</Pill></td>
                <td className="small">{a.lastEvaluation ? <>{a.lastEvaluation.signal}: {a.lastEvaluation.reason} <span className="muted">({ago(a.lastEvaluation.at, now)})</span></> : <span className="muted">waiting for a closed bar</span>}</td>
                <td className="r num">{a.decisions} / {a.holds}</td>
                <td className="r">
                  {perms("strategies.write") && a.status !== "stopped" && (
                    <>
                      <button className="ghost small" disabled={busy} onClick={() => void run(() => setStatus({ assignmentId: a.id, status: a.status === "active" ? "paused" : "active" }))}>{a.status === "active" ? "Pause" : "Resume"}</button>
                      <button className="ghost small" disabled={busy} onClick={() => confirm("Stop this assignment? Orders and positions stay as they are.") && void run(() => setStatus({ assignmentId: a.id, status: "stopped" }))}>Stop</button>
                    </>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {s.assignments.map((a) => <Decisions key={a.id} assignmentId={a.id} />)}
      <More summary={`Revisions (${s.revisions.length})`}>
        {s.revisions.map((r) => (
          <div key={r.id} className="revision">
            <strong>Revision {r.revision}</strong> <span className="muted small">{r.kind}@{r.kindVersion} · {time(r.createdAt)} · {r.createdBy.id}</span>
            <div className="small">{r.note}</div>
            <Json value={{ instruments: r.instruments, params: r.params }} />
          </div>
        ))}
      </More>
    </Section>
  );
}

function Decisions({ assignmentId }: { assignmentId: string }) {
  const rows = useQueryState(api.strategies.listDecisions, { assignmentId, limit: 30 }).data ?? [];
  if (!rows.length) return null;
  return (
    <More summary={`Decisions that acted (${rows.length}${rows.length === 30 ? "+" : ""})`}>
      <table className="table compact">
        <thead><tr><th>Bar</th><th>Signal</th><th>Reason</th><th>Indicators</th><th /></tr></thead>
        <tbody>
          {rows.map((d) => (
            <tr key={d.id}>
              <td>{time(d.barStart)}</td>
              <td>{d.signal}</td>
              <td className="small">{d.reason}</td>
              <td className="small mono">{Object.entries(d.indicators).map(([k, v]) => `${k}=${Number(v.toPrecision(5))}`).join(" ")}</td>
              <td>{d.proposalIds[0] && <a href={`#/trading?explain=${d.proposalIds[0]}`}>Why →</a>}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </More>
  );
}

function Backtests({ perms }: { perms: Perms }) {
  const list = useQueryState(api.backtests.list, {}).data ?? [];
  const [open, setOpen] = useState<string | null>(null);
  const [compare, setCompare] = useState<string[]>([]);
  const cmp = useQueryState(api.backtests.compare, compare.length >= 2 ? { ids: compare } : "skip").data;
  if (!list.length) return <Section title="Backtests"><Empty>No backtests yet. A strategy's "Backtest" button replays the stored bars through the same runtime the live engine uses.</Empty></Section>;
  const m = (b: (typeof list)[number]) => b.metrics as Record<string, number>;
  return (
    <Section title="Backtests" hint="Reproducible from their fingerprints. Small samples and selection among many runs overstate results.">
      <table className="table">
        <thead><tr><th /><th>Backtest</th><th>Period</th><th className="r">Return</th><th className="r">Max drawdown</th><th className="r">Sharpe</th><th className="r">Trades</th><th className="r">Fees</th><th /></tr></thead>
        <tbody>
          {list.map((b) => (
            <tr key={b.id}>
              <td><input type="checkbox" aria-label="Compare" checked={compare.includes(b.id)} onChange={(e) => setCompare(e.target.checked ? [...compare, b.id] : compare.filter((x) => x !== b.id))} /></td>
              <td><strong>{b.name}</strong><div className="muted small">{b.kind}@{b.kindVersion} · {b.bars} bars</div></td>
              <td className="small">{time(b.from)} → {time(b.to)}</td>
              <td className={`r num ${m(b).totalReturn >= 0 ? "up" : "down"}`}>{pct(m(b).totalReturn)}</td>
              <td className="r num">{pct(m(b).maxDrawdown)}</td>
              <td className="r num">{Number(m(b).sharpe).toFixed(2)}</td>
              <td className="r num">{m(b).trades}</td>
              <td className="r num">{money(m(b).fees)}</td>
              <td><button className="ghost small" onClick={() => setOpen(open === b.id ? null : b.id)}>{open === b.id ? "Close" : "Open"}</button></td>
            </tr>
          ))}
        </tbody>
      </table>
      {cmp && (
        <div className="callout">
          <strong>Comparison.</strong> {cmp.caution} {cmp.rows.some((r) => !r.sameDataset) && <Pill tone="warn">different datasets: not directly comparable</Pill>}
        </div>
      )}
      {open && <BacktestDetail id={open} perms={perms} />}
    </Section>
  );
}

function BacktestDetail({ id, perms }: { id: string; perms: Perms }) {
  const b = useQueryState(api.backtests.get, { id }).data;
  const reproduce = useMutation(api.backtests.reproduce);
  const { run, busy } = useRun();
  if (!b) return null;
  const m = b.metrics as Record<string, number | string>;
  return (
    <div className="panel">
      {m.sampleWarning && <div className="callout warn">{String(m.sampleWarning)}</div>}
      <div className="stats">
        <Stat label="Total return" value={pct(m.totalReturn as number)} tone={(m.totalReturn as number) >= 0 ? "up" : "down"} sub={`annualized ${pct(m.annualizedReturn as number)}`} />
        <Stat label="Max drawdown" value={pct(m.maxDrawdown as number)} sub={`Sharpe ${Number(m.sharpe).toFixed(2)} · Sortino ${Number(m.sortino).toFixed(2)}`} />
        <Stat label="Trades" value={String(m.trades)} sub={`win rate ${pct(m.winRate as number, 0)} · profit factor ${typeof m.profitFactor === "number" ? m.profitFactor.toFixed(2) : m.profitFactor}`} />
        <Stat label="Costs" value={money(m.fees as number)} sub={`turnover ${Number(m.turnover).toFixed(1)}× · exposure ${pct(m.exposure as number, 0)}`} />
      </div>
      <LineChart points={b.curve.map((p) => ({ t: p.t, v: p.equity }))} label="Backtest equity" format={(v) => money(v)} baseline={b.startingCash} />
      <div className="row">
        {perms("backtests.run") && <button className="secondary" disabled={busy} onClick={() => void run(() => reproduce({ backtestId: b.id }), (r) => (r.reproduced ? "Reproduced: same inputs, same result." : `Not reproduced: ${r.differences.join("; ")}`))}>Reproduce</button>}
        <span className="muted small mono">fingerprint {b.fingerprint.slice(0, 16)}… · dataset {b.datasetFingerprint.slice(0, 16)}…</span>
      </div>
      <More summary="Assumptions">
        <ul>{b.assumptionsStated.map((a) => <li key={a}>{a}</li>)}</ul>
        <Json value={{ assumptions: b.assumptions, limits: b.limits, params: b.params }} />
      </More>
      <More summary={`Risk rejections (${b.orders.rejected} of ${b.orders.total} proposals)`}>
        {b.orders.topRejections.length ? <ul>{b.orders.topRejections.map((r) => <li key={r.reason}>{r.count} × {r.reason}</li>)}</ul> : <Empty>None.</Empty>}
      </More>
    </div>
  );
}
