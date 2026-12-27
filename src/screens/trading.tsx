import { useEffect, useState } from "react";
import { useMutation, useQueryState } from "@feltdb/feltkit/react";
import { api } from "../../feltkit/_generated/api";
import type { Perms } from "../App";
import { clock, Empty, Json, money, More, Page, Pill, PnL, price, qty, Section, time, useRun } from "../ui";

const explainFromHash = () => new URLSearchParams(location.hash.split("?")[1] ?? "").get("explain");

export function Trading({ perms }: { perms: Perms }) {
  const accounts = useQueryState(api.portfolio.listAccounts).data ?? [];
  const orders = useQueryState(api.orders.listOrders, { limit: 100 }).data ?? [];
  const fills = useQueryState(api.orders.listFills, { limit: 100 }).data ?? [];
  const proposals = useQueryState(api.orders.listProposals, { limit: 100 }).data ?? [];
  const [explain, setExplain] = useState<string | null>(explainFromHash());
  const [proposing, setProposing] = useState(false);
  useEffect(() => {
    const on = () => setExplain(explainFromHash());
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  const name = (id: string) => accounts.find((a) => a.id === id)?.name ?? id;
  const open = orders.filter((o) => ["authorized", "submitting", "open", "partially_filled", "cancel_requested", "unknown"].includes(o.status));
  const positions = accounts.flatMap((a) => a.positions.map((p) => ({ ...p, account: a.name })));
  const unknown = open.filter((o) => o.status === "unknown").length;
  const cancel = useMutation(api.orders.cancel);
  const { run, busy } = useRun();

  return (
    <Page
      title="Trading"
      tone={unknown ? "warn" : undefined}
      outcome={`${positions.length} open position${positions.length === 1 ? "" : "s"} and ${open.length} working order${open.length === 1 ? "" : "s"}.${unknown ? ` ${unknown} order${unknown === 1 ? " has" : "s have"} an unknown outcome and wait for reconciliation with the venue.` : ""} Every order passed the risk engine; every fill cites what it filled against.`}
      action={perms("proposals.submit") && <button onClick={() => setProposing((v) => !v)}>{proposing ? "Close" : "Propose a trade"}</button>}
    >
      {proposing && <Propose accounts={accounts} />}
      {explain && <Explain proposalId={explain} onClose={() => { setExplain(null); location.hash = "/trading"; }} />}

      <Section title="Positions" hint="Unrealized P&L = quantity × (mark − average entry). Marks are the latest mid.">
        {!positions.length ? <Empty>No open positions.</Empty> : (
          <table className="table">
            <thead><tr><th>Account</th><th>Instrument</th><th className="r">Qty</th><th className="r">Avg entry</th><th className="r">Mark</th><th className="r">Unrealized</th><th className="r">Realized</th><th className="r">Fees</th></tr></thead>
            <tbody>
              {positions.map((p) => (
                <tr key={p.id}><td>{p.account}</td><td>{p.instrumentKey}</td><td className="r num">{qty(p.qty)}</td><td className="r num">{price(p.avgPrice)}</td><td className="r num">{price(p.mark)}</td><td className="r num"><PnL value={p.qty * (p.mark - p.avgPrice)} /></td><td className="r num"><PnL value={p.realizedPnl} /></td><td className="r num">{money(p.fees)}</td></tr>
              ))}
            </tbody>
          </table>
        )}
      </Section>

      <Section title="Orders" hint="Status moves only on what the venue (or the simulated venue) reports. A returned request is not a fill.">
        {!orders.length ? <Empty>No orders yet.</Empty> : (
          <table className="table">
            <thead><tr><th>Accepted</th><th>Account</th><th>Order</th><th className="r">Filled</th><th>Status</th><th /></tr></thead>
            <tbody>
              {orders.map((o) => (
                <tr key={o.id}>
                  <td className="small">{time(o.acceptedAt)}</td>
                  <td>{name(o.accountId)} <span className="muted small">{o.mode}</span></td>
                  <td>{o.side} {qty(o.qty)} {o.instrumentKey} <span className="muted small">{o.type}{o.limitPrice ? ` @ ${o.limitPrice}` : ""} · {o.execution}</span></td>
                  <td className="r num">{qty(o.filledQty)}{o.filledQty ? ` @ ${price(o.avgFillPrice)}` : ""}</td>
                  <td><Pill tone={o.status === "filled" ? "ok" : o.status === "unknown" ? "warn" : ["rejected", "cancelled", "expired"].includes(o.status) ? "neutral" : "info"}>{o.status.replace("_", " ")}</Pill></td>
                  <td className="r">
                    <a href={`#/trading?explain=${o.proposalId}`}>Why →</a>{" "}
                    {perms("orders.cancel") && open.includes(o) && o.status !== "cancel_requested" && <button className="ghost small" disabled={busy} onClick={() => void run(() => cancel({ orderId: o.id, reason: "cancelled from the Trading screen" }))}>Cancel</button>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Section>

      <div className="grid2">
        <Section title="Executions">
          {!fills.length ? <Empty>No fills yet.</Empty> : (
            <table className="table compact">
              <thead><tr><th>Time</th><th>Fill</th><th className="r">Fee</th><th>Source</th></tr></thead>
              <tbody>{fills.map((f) => <tr key={f.id}><td className="small nowrap">{clock(f.time)}</td><td>{f.side} {qty(f.qty)} @ {price(f.price)}</td><td className="r num">{money(f.fee)}</td><td className="small">{f.source} · {f.liquidity}</td></tr>)}</tbody>
            </table>
          )}
        </Section>
        <Section title="Risk verdicts" hint="Every proposal, approved or not, with the checks that failed.">
          {!proposals.length ? <Empty>No proposals yet.</Empty> : (
            <ul className="list">
              {proposals.slice(0, 40).map((p) => (
                <li key={p.id}>
                  <Pill tone={p.approved ? "ok" : "danger"}>{p.approved ? "approved" : "rejected"}</Pill>{" "}
                  {(p.intent as { side: string }).side} {qty((p.intent as { qty: number }).qty)} {p.instrumentKey} <span className="muted small">· {p.origin} · {time(p.createdAt)}</span>{" "}
                  <a href={`#/trading?explain=${p.id}`}>Why →</a>
                  {!p.approved && <div className="small down">{p.reasons.join("; ")}</div>}
                </li>
              ))}
            </ul>
          )}
        </Section>
      </div>
    </Page>
  );
}

function Propose({ accounts }: { accounts: Array<{ id: string; name: string; mode: string; venue: string }> }) {
  const instruments = useQueryState(api.market.listInstruments, {}).data ?? [];
  const submit = useMutation(api.orders.submit);
  const { run, busy } = useRun();
  const [f, setF] = useState({ accountId: accounts[0]?.id ?? "", instrumentId: "", side: "buy" as "buy" | "sell", qty: "", type: "market" as "market" | "limit", limitPrice: "", reason: "" });
  const intent = { instrumentId: f.instrumentId, side: f.side, qty: Number(f.qty) || 0, type: f.type, ...(f.type === "limit" && f.limitPrice ? { limitPrice: Number(f.limitPrice) } : {}), reason: f.reason || "manual" };
  const ready = f.accountId && f.instrumentId && Number(f.qty) > 0;
  const dry = useQueryState(api.orders.evaluate, ready ? { accountId: f.accountId, intent } : "skip").data;
  const venue = accounts.find((a) => a.id === f.accountId)?.venue;
  return (
    <Section title="Propose a trade" hint="The risk engine's verdict updates as you type (a dry run: nothing is recorded until you submit).">
      <form className="form inline" onSubmit={(e) => { e.preventDefault(); void run(() => submit({ accountId: f.accountId, intent, clientKey: crypto.randomUUID() }), (r) => (r.approved ? "Approved: the order is working." : `Rejected: ${r.reasons.join("; ")}`)); }}>
        <label>Account<select value={f.accountId} onChange={(e) => setF({ ...f, accountId: e.target.value })}>{accounts.map((a) => <option key={a.id} value={a.id}>{a.name} ({a.mode})</option>)}</select></label>
        <label>Instrument<select value={f.instrumentId} onChange={(e) => setF({ ...f, instrumentId: e.target.value })}><option value="">Choose…</option>{instruments.filter((i) => i.venue === venue).map((i) => <option key={i.key} value={i.key}>{i.key}</option>)}</select></label>
        <label>Side<select value={f.side} onChange={(e) => setF({ ...f, side: e.target.value as "buy" | "sell" })}><option>buy</option><option>sell</option></select></label>
        <label>Quantity<input inputMode="decimal" value={f.qty} onChange={(e) => setF({ ...f, qty: e.target.value })} placeholder="0.01" /></label>
        <label>Type<select value={f.type} onChange={(e) => setF({ ...f, type: e.target.value as "market" | "limit" })}><option>market</option><option>limit</option></select></label>
        {f.type === "limit" && <label>Limit<input inputMode="decimal" value={f.limitPrice} onChange={(e) => setF({ ...f, limitPrice: e.target.value })} /></label>}
        <label className="grow">Why<input value={f.reason} onChange={(e) => setF({ ...f, reason: e.target.value })} placeholder="kept with the proposal" /></label>
        <button disabled={busy || !ready}>Submit</button>
      </form>
      {dry && (
        <div className={`callout ${dry.approved ? "" : "warn"}`}>
          <strong>{dry.approved ? `Would be approved (${dry.qty} after rounding to the venue's size step).` : "Would be rejected:"}</strong> {!dry.approved && dry.reasons.join("; ")}
          <More summary={`All ${dry.checks.length} checks`}><ul className="checks">{dry.checks.map((c) => <li key={c.rule} className={c.passed ? "" : "down"}>{c.passed ? "✓" : "✗"} <strong>{c.rule}</strong>: {c.detail}</li>)}</ul></More>
        </div>
      )}
    </Section>
  );
}

function Explain({ proposalId, onClose }: { proposalId: string; onClose: () => void }) {
  const x = useQueryState(api.orders.explain, { proposalId });
  if (x.error) return <Section title="Why this trade"><Empty>{x.error.message}</Empty></Section>;
  const e = x.data;
  if (!e) return null;
  const inputs = Object.entries(e.inputs);
  return (
    <Section title="Why this trade" aside={<button className="ghost small" onClick={onClose}>Close</button>}>
      <ol className="story">{e.story.map((s) => <li key={s}>{s}</li>)}</ol>
      <More summary={`Risk checks (${e.proposal.checks.length})`}>
        <ul className="checks">{e.proposal.checks.map((c) => <li key={c.rule} className={c.passed ? "" : "down"}>{c.passed ? "✓" : "✗"} <strong>{c.rule}</strong>: {c.detail}</li>)}</ul>
      </More>
      {e.decision && (
        <More summary="The decision: indicators and the bars it saw">
          <Json value={{ signal: e.decision.signal, reason: e.decision.reason, indicators: e.decision.indicators, intents: e.decision.intents }} />
          {inputs.map(([k, rows]) => (
            <table key={k} className="table compact">
              <caption>{k}: last {Math.min(10, rows.length)} of {rows.length} closed bars</caption>
              <thead><tr><th>Start</th><th className="r">Open</th><th className="r">High</th><th className="r">Low</th><th className="r">Close</th><th className="r">Volume</th></tr></thead>
              <tbody>{rows.slice(-10).map((r) => <tr key={r[0]}><td>{time(r[0])}</td>{r.slice(1).map((v, i) => <td key={i} className="r num">{price(v)}</td>)}</tr>)}</tbody>
            </table>
          ))}
        </More>
      )}
      <More summary={`Evidence snapshots (${e.observations.length}) with the venue's raw messages`}>
        {e.observations.map((o) => <div key={o.id}><div className="small muted">{o.reason} · {o.provider} · venue time {time(o.eventTime)} · received {o.latencyMs} ms later</div><pre className="json">{o.raw}</pre></div>)}
      </More>
      <More summary={`Event chain (${e.events.length})`}>
        <table className="table compact">
          <thead><tr><th>#</th><th>Event</th><th>By</th><th>Time</th></tr></thead>
          <tbody>{e.events.map((ev) => <tr key={ev.id}><td>{ev.seq}</td><td>{ev.type}</td><td className="small">{ev.actor}</td><td className="small">{time(ev.at)}</td></tr>)}</tbody>
        </table>
      </More>
    </Section>
  );
}
