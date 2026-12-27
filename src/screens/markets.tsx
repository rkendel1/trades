import { useMemo, useState } from "react";
import { useQueryState } from "@feltdb/feltkit/react";
import { api } from "../../feltkit/_generated/api";
import { realizedVol } from "../../shared/indicators";
import { mid, spreadBps } from "../../shared/types";
import { ago, Empty, Json, LineChart, More, num, Page, Pill, price, Section, Stat, time, useNow } from "../ui";

export function Markets() {
  const now = useNow();
  const [search, setSearch] = useState("");
  const [picked, setPicked] = useState<string | null>(null);
  const instruments = useQueryState(api.market.listInstruments, search.trim() ? { search } : {}).data ?? [];
  const quotes = useQueryState(api.market.listQuotes).data;
  const byKey = new Map((quotes?.quotes ?? []).map((q) => [q.instrumentKey, q]));
  const streaming = instruments.filter((i) => byKey.has(i.key)).length;
  const selected = picked ?? quotes?.quotes[0]?.instrumentKey ?? null;
  const staleAfter = quotes?.staleAfterMs ?? 5000;

  // The same asset on several venues: never fungible, but worth comparing.
  const comparisons = useMemo(() => {
    const groups = new Map<string, typeof instruments>();
    for (const i of instruments) if (byKey.has(i.key)) groups.set(`${i.base}/${i.quote}`, [...(groups.get(`${i.base}/${i.quote}`) ?? []), i]);
    return [...groups.entries()].filter(([, l]) => l.length > 1);
  }, [instruments, quotes]);

  return (
    <Page
      title="Markets"
      outcome={instruments.length ? `${instruments.length} instrument${instruments.length === 1 ? "" : "s"} known, ${streaming} streaming. Prices are what the venues report, with their age.` : "No instruments yet: the gateway registers them as it discovers venues."}
      action={<input className="search" type="search" placeholder="Search symbols (BTC, ETH, AAPL…)" value={search} onChange={(e) => setSearch(e.target.value)} aria-label="Search instruments" />}
    >
      <Section title="Instruments">
        {!instruments.length ? <Empty>Nothing matches.</Empty> : (
          <table className="table">
            <thead><tr><th>Instrument</th><th>Class</th><th className="r">Bid</th><th className="r">Ask</th><th className="r">Spread</th><th>As of</th><th>Session</th><th>Status</th></tr></thead>
            <tbody>
              {instruments.map((i) => {
                const q = byKey.get(i.key);
                const stale = q ? now - q.eventTime > staleAfter : true;
                return (
                  <tr key={i.id} className={selected === i.key ? "selected" : "clickable"} onClick={() => setPicked(i.key)}>
                    <td><strong>{i.symbol}</strong> <span className="muted small">{i.venue}</span></td>
                    <td>{i.assetClass}</td>
                    <td className="r num">{price(q?.bid)}</td>
                    <td className="r num">{price(q?.ask)}</td>
                    <td className="r num">{q ? `${spreadBps(q).toFixed(1)} bps` : "–"}</td>
                    <td>{!q ? <span className="muted">no data</span> : stale ? <Pill tone="warn">stale · {ago(q.eventTime, now)}</Pill> : <Pill tone="ok">{ago(q.eventTime, now)}</Pill>}</td>
                    <td className="small">{i.session}</td>
                    <td><Pill tone={i.status === "online" ? "ok" : "warn"}>{i.status}</Pill></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </Section>
      {selected && <InstrumentDetail instrumentKey={selected} />}
      {comparisons.length > 0 && (
        <Section title="Same asset, different venues" hint="Each venue's balances are separate: a price gap is information, not an executable arbitrage without funds on both venues.">
          <table className="table">
            <thead><tr><th>Asset</th><th>Venue</th><th className="r">Mid</th><th className="r">vs. first venue</th></tr></thead>
            <tbody>
              {comparisons.flatMap(([asset, list]) => {
                const ref = mid(byKey.get(list[0].key)!);
                return list.map((i) => {
                  const m = mid(byKey.get(i.key)!);
                  return <tr key={i.key}><td>{asset}</td><td>{i.venue}</td><td className="r num">{price(m)}</td><td className="r num">{(((m - ref) / ref) * 10_000).toFixed(1)} bps</td></tr>;
                });
              })}
            </tbody>
          </table>
        </Section>
      )}
    </Page>
  );
}

function InstrumentDetail({ instrumentKey }: { instrumentKey: string }) {
  const bars = useQueryState(api.market.listBars, { instrumentKey, limit: 240 }).data ?? [];
  const evidence = useQueryState(api.market.listEvidence, { instrumentKey, limit: 10 }).data ?? [];
  const [ins] = useQueryState(api.market.listInstruments, { search: instrumentKey.split(":")[1].split(/[-/]/)[0], limit: 50 }).data?.filter((i) => i.key === instrumentKey) ?? [];
  const closed = bars.filter((b) => b.closed);
  const closes = closed.map((b) => b.close);
  const vol = realizedVol(closes, Math.min(60, closes.length - 1));
  const volume = closed.slice(-60).reduce((s, b) => s + b.volume, 0);
  return (
    <Section title={instrumentKey} hint="Closes of 1-minute bars built from the venue's trades (the trades themselves are streamed, not stored).">
      <div className="stats">
        <Stat label="Last close" value={price(closes.at(-1))} sub={closed.at(-1) ? time(closed.at(-1)!.start + 60_000) : undefined} />
        <Stat label="Volatility" value={Number.isFinite(vol) ? `${(vol * 100).toFixed(3)}% / min` : "–"} sub="std. dev. of 1-minute log returns, last hour" />
        <Stat label="Volume, last hour" value={num(volume, 4)} sub={ins ? ins.base : undefined} />
        <Stat label="Bars" value={String(closed.length)} sub="closed, in view" />
      </div>
      <LineChart points={closed.map((b) => ({ t: b.start + b.interval, v: b.close }))} label="Close" />
      {ins && (
        <More summary="Venue rules for this instrument">
          <table className="table compact">
            <tbody>
              <tr><td>Price increment</td><td>{ins.priceIncrement}</td></tr>
              <tr><td>Size increment</td><td>{ins.sizeIncrement}</td></tr>
              <tr><td>Minimum size / notional</td><td>{ins.minSize} / {ins.minNotional} {ins.quote}</td></tr>
              <tr><td>Session · settlement</td><td>{ins.session} · {ins.settlement}</td></tr>
              <tr><td>Shortable</td><td>{ins.shortable ? "yes" : "no"}</td></tr>
            </tbody>
          </table>
          <Json value={JSON.parse(ins.raw)} />
        </More>
      )}
      <More summary={`Evidence snapshots (${evidence.length}): quotes something acted on`}>
        {!evidence.length ? <Empty>None yet: a snapshot is kept only when a decision, a risk verdict or a fill uses a quote.</Empty> : (
          <table className="table compact">
            <thead><tr><th>Venue time</th><th>Why</th><th className="r">Bid</th><th className="r">Ask</th><th className="r">Latency</th></tr></thead>
            <tbody>{evidence.map((e) => <tr key={e.id}><td>{time(e.eventTime)}</td><td>{e.reason}</td><td className="r num">{price((e.data as { bid: number }).bid)}</td><td className="r num">{price((e.data as { ask: number }).ask)}</td><td className="r num">{e.latencyMs} ms</td></tr>)}</tbody>
          </table>
        )}
      </More>
    </Section>
  );
}
