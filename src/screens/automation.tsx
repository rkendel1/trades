import { useState } from "react";
import { useMutation, useQueryState } from "@feltdb/feltkit/react";
import { api } from "../../feltkit/_generated/api";
import type { Perms } from "../App";
import { Empty, money, More, Page, Pill, Section, time, useRun } from "../ui";

export function Automation({ perms }: { perms: Perms }) {
  const controls = useQueryState(api.portfolio.getControls).data;
  const accounts = useQueryState(api.portfolio.listAccounts).data ?? [];
  const halt = useMutation(api.orders.halt);
  const resume = useMutation(api.orders.resume);
  const cancelAll = useMutation(api.orders.cancelAll);
  const { run, busy } = useRun();
  const [creating, setCreating] = useState(false);
  const live = accounts.filter((a) => a.mode === "live");
  const liveAuthorized = live.filter((a) => a.liveAuthorization && a.liveAuthorization.until > Date.now());
  const ask = (q: string) => prompt(q)?.trim();

  return (
    <Page
      title="Automation"
      tone={controls?.tradingHalted ? "danger" : liveAuthorized.length ? "warn" : "ok"}
      outcome={controls?.tradingHalted
        ? `Trading is halted${controls.haltedBy ? ` by ${controls.haltedBy.id}` : ""}${controls.haltedAt ? ` since ${time(controls.haltedAt)}` : ""}: ${controls.haltReason}.`
        : liveAuthorized.length
          ? `Live trading is authorized on ${liveAuthorized.length} account${liveAuthorized.length === 1 ? "" : "s"}. Every other account trades without real money.`
          : `No real money is at risk: ${accounts.length ? "every account is in simulation or paper" : "there are no accounts yet"}. Simulation is the default; live trading needs a person's explicit, time-limited authorization.`}
      action={controls?.tradingHalted
        ? perms("controls.resume") && <button disabled={busy} onClick={() => { const r = ask("Resume trading. Why is it safe now?"); if (r) void run(() => resume({ reason: r }), "Trading resumed."); }}>Resume trading</button>
        : perms("controls.halt") && <button className="danger" disabled={busy} onClick={() => { const r = ask("Halt all trading now. Why?"); if (r) void run(() => halt({ reason: r }), "Trading halted."); }}>Halt all trading</button>}
    >
      <Section title="Global controls" hint="Three separate operations. Halting stops new orders only; it neither cancels nor closes. Closing positions works while halted.">
        <div className="controls">
          <div className="control">
            <strong>Stop new orders</strong>
            <p className="small muted">Every account, every strategy, every agent. Orders not yet sent to a venue are held back too.</p>
            {controls?.tradingHalted ? <Pill tone="danger">halted</Pill> : perms("controls.halt") && <button className="danger" disabled={busy} onClick={() => { const r = ask("Why halt?"); if (r) void run(() => halt({ reason: r }), "Trading halted."); }}>Halt</button>}
          </div>
          <div className="control">
            <strong>Cancel working orders</strong>
            <p className="small muted">All accounts. Positions stay open.</p>
            {perms("orders.cancel") && <button className="secondary" disabled={busy} onClick={() => { const r = ask("Cancel every working order. Why?"); if (r) void run(() => cancelAll({ reason: r }), (x) => `${x.cancelled} cancelled, ${x.requested} waiting for the venue to confirm.`); }}>Cancel all orders</button>}
          </div>
          <div className="control">
            <strong>Close positions</strong>
            <p className="small muted">Per account, below: reduce-only market orders that still need fresh data.</p>
          </div>
        </div>
      </Section>

      <Section title="Accounts" aside={perms("accounts.write") && <button className="secondary small" onClick={() => setCreating((v) => !v)}>{creating ? "Close" : "Open an account"}</button>}>
        {creating && <CreateAccount onDone={() => setCreating(false)} />}
        {!accounts.length ? <Empty>No accounts yet.</Empty> : accounts.map((a) => <AccountCard key={a.id} a={a} perms={perms} />)}
      </Section>
      <Retention perms={perms} />
    </Page>
  );
}

type AccountRow = NonNullable<ReturnType<typeof useQueryState<typeof api.portfolio.listAccounts>>["data"]>[number];

function AccountCard({ a, perms }: { a: AccountRow; perms: Perms }) {
  const flatten = useMutation(api.orders.flatten);
  const reset = useMutation(api.portfolio.resetBreaker);
  const authorize = useMutation(api.portfolio.authorizeLive);
  const revoke = useMutation(api.portfolio.revokeLive);
  const limits = useQueryState(api.portfolio.getLimits, { accountId: a.id }).data;
  const setLimits = useMutation(api.portfolio.setLimits);
  const { run, busy } = useRun();
  const [edit, setEdit] = useState<Record<string, string> | null>(null);
  const liveOn = a.liveAuthorization && a.liveAuthorization.until > Date.now();
  return (
    <div className="panel">
      <div className="row wrap between">
        <div>
          <strong>{a.name}</strong>{" "}
          <Pill tone={a.mode === "live" ? (liveOn ? "danger" : "warn") : a.mode === "paper" ? "info" : "neutral"}>{a.mode}{a.mode === "live" ? (liveOn ? " · authorized" : " · not authorized") : ""}</Pill>{" "}
          <span className="muted small">{a.venue} · executes {a.execution === "internal" ? "on the simulated venue" : `on ${a.execution}`}</span>
          <div className="small">Equity {money(a.equity)} · cash {money(a.cash)} · {a.positions.length} position{a.positions.length === 1 ? "" : "s"} · {a.openOrders} working order{a.openOrders === 1 ? "" : "s"}</div>
        </div>
        <div className="row">
          {perms("positions.flatten") && a.positions.length > 0 && <button className="secondary small" disabled={busy} onClick={() => { const r = prompt(`Close every position of ${a.name}. Why?`); if (r) void run(() => flatten({ accountId: a.id, reason: r }), (x) => x.map((p) => `${p.instrumentKey}: ${p.approved ? "closing" : `refused (${p.reasons.join("; ")})`}`).join(" · ")); }}>Close positions</button>}
        </div>
      </div>
      <div className="row wrap">
        {a.breakers.map((b) => (
          <span key={b.name}>
            <Pill tone={b.tripped ? "danger" : "ok"} title={b.reason}>{b.name.replace("_", " ")} {b.tripped ? "tripped" : "clear"}</Pill>
            {b.tripped && perms("controls.resume") && <button className="ghost small" disabled={busy} onClick={() => { const r = prompt(`Reset ${b.name}. Why?`); if (r) void run(() => reset({ accountId: a.id, name: b.name as "daily_loss" | "drawdown", reason: r, rebasePeak: b.name === "drawdown" && confirm("Measure drawdown from today's equity from now on?") }), "Breaker reset. It trips again if the limit is still breached."); }}>Reset</button>}
          </span>
        ))}
      </div>
      {a.mode === "live" && (
        <div className="callout warn">
          {liveOn ? <>Authorized by {a.liveAuthorization!.by} until {time(a.liveAuthorization!.until)}. {perms("controls.halt") && <button className="danger small" disabled={busy} onClick={() => void run(() => revoke({ accountId: a.id, reason: "revoked from Automation" }), "Live authorization ended.")}>End now</button>}</>
            : <>Not authorized: this account cannot trade. {a.connection ? `Key verified ${time(a.connection.verifiedAt)}: ${a.connection.canWithdraw ? "CAN WITHDRAW (refused)" : "trade-only"}.` : "The gateway has not verified a key for it."}{" "}
              {perms("trading.live.authorize") && <button className="small" disabled={busy} onClick={() => { const c = prompt(`Real money. Type exactly: LIVE ${a.name}`); const h = c && Number(prompt("For how many hours (at most 24)?", "1")); if (c && h) void run(() => authorize({ accountId: a.id, confirmation: c, hours: h }), "Live trading authorized."); }}>Authorize live trading…</button>}</>}
        </div>
      )}
      {limits && (
        <More summary={`Risk limits (revision ${limits.revision})`}>
          <table className="table compact">
            <tbody>
              {Object.entries(limits.limits).map(([k, v]) => (
                <tr key={k}>
                  <td>{k}</td>
                  <td className="r num">{edit ? <input value={edit[k] ?? String(v)} onChange={(e) => setEdit({ ...edit, [k]: e.target.value })} /> : String(v)}</td>
                  <td className="muted small">{String((limits.defaults as Record<string, unknown>)[k]) !== String(v) ? `default ${String((limits.defaults as Record<string, unknown>)[k])}` : ""}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {perms("risk.write") && (edit ? (
            <div className="row">
              <button disabled={busy} onClick={() => {
                const reason = prompt("Why change the limits? (kept in the trail)");
                if (!reason) return;
                const next = Object.fromEntries(Object.entries(edit).map(([k, v]) => [k, v === "true" ? true : v === "false" ? false : Number(v)]));
                void run(() => setLimits({ accountId: a.id, limits: next, reason }), "Limits changed.").then(() => setEdit(null));
              }}>Save limits</button>
              <button className="ghost" onClick={() => setEdit(null)}>Cancel</button>
            </div>
          ) : <button className="ghost small" onClick={() => setEdit({})}>Change limits</button>)}
        </More>
      )}
    </div>
  );
}

function CreateAccount({ onDone }: { onDone: () => void }) {
  const create = useMutation(api.portfolio.createAccount);
  const { run, busy } = useRun();
  const [f, setF] = useState({ name: "", mode: "simulation" as "simulation" | "paper", venue: "coinbase", execution: "internal" as "internal" | "alpaca", startingCash: "10000" });
  return (
    <form className="form inline" onSubmit={(e) => { e.preventDefault(); void run(() => create({ ...f, startingCash: Number(f.startingCash) }), "Account opened.").then((r) => r && onDone()); }}>
      <label>Name<input required value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></label>
      <label>Mode<select value={f.mode} onChange={(e) => setF({ ...f, mode: e.target.value as "simulation" | "paper", execution: e.target.value === "simulation" ? "internal" : f.execution })}><option value="simulation">Simulation (synthetic capital)</option><option value="paper">Paper (real-time, no real money)</option></select></label>
      <label>Venue<input value={f.venue} onChange={(e) => setF({ ...f, venue: e.target.value })} /></label>
      <label>Execution<select value={f.execution} disabled={f.mode === "simulation"} onChange={(e) => setF({ ...f, execution: e.target.value as "internal" | "alpaca" })}><option value="internal">Simulated venue</option><option value="alpaca">Alpaca paper (via gateway)</option></select></label>
      <label>Starting cash<input inputMode="decimal" value={f.startingCash} onChange={(e) => setF({ ...f, startingCash: e.target.value })} /></label>
      <button disabled={busy}>Open</button>
    </form>
  );
}

function Retention({ perms }: { perms: Perms }) {
  const st = useQueryState(api.retention.status).data;
  const purge = useMutation(api.retention.purge);
  const { run, busy } = useRun();
  if (!st) return null;
  return (
    <Section title="Data retention" hint="Market ticks stream through; what is kept is what acted on them.">
      <ul>{st.policy.map((p) => <li key={p} className="small">{p}</li>)}</ul>
      <More summary="What is stored now">
        <table className="table compact"><tbody>{Object.entries(st.stored).map(([k, v]) => <tr key={k}><td>{k}</td><td className="r num">{v}</td></tr>)}</tbody></table>
        <p className="small muted">{st.journal}{st.oldestLiveBar ? ` Oldest live bar: ${time(st.oldestLiveBar)}.` : ""}</p>
        {perms("retention.manage") && <button className="secondary small" disabled={busy} onClick={() => void run(() => purge({}), (r) => `Purged ${r.liveBars} bars, ${r.minuteValuations + r.hourlyValuations} equity points${r.complete ? "" : "; more remain"}.`)}>Purge expired data now</button>}
      </More>
    </Section>
  );
}
