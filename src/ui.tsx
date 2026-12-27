/**
 * Shared pieces of the interface. Every screen opens with a plain-language outcome and one obvious next action;
 * technical detail sits in expandable sections.
 */
import { createContext, useContext, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { describe } from "../shared/rules";

// ---- Formatting (the browser has locale data; the backend does not, so formatting lives here) ----

const usdFmt = new Intl.NumberFormat(undefined, { style: "currency", currency: "USD", maximumFractionDigits: 2 });
export const money = (n: number | undefined, currency = "USD") =>
  n === undefined || !Number.isFinite(n) ? "–" : currency === "USD" ? usdFmt.format(n) : `${n.toFixed(2)} ${currency}`;
export const signedMoney = (n: number) => `${n > 0 ? "+" : n < 0 ? "−" : ""}${money(Math.abs(n))}`;
export const num = (n: number | undefined, digits = 4) => (n === undefined || !Number.isFinite(n) ? "–" : Number(n.toPrecision(Math.max(1, digits + 2))).toLocaleString(undefined, { maximumFractionDigits: digits }));
/** A quantity: at most 8 decimals, no floating-point residue, no exponent notation. */
export const qty = (n: number | undefined) => (n === undefined || !Number.isFinite(n) ? "–" : n.toLocaleString(undefined, { maximumFractionDigits: 8 }));
export const price = (n: number | undefined) => (n === undefined ? "–" : n.toLocaleString(undefined, { maximumFractionDigits: n < 10 ? 6 : 2 }));
export const pct = (n: number | undefined, digits = 2) => (n === undefined || !Number.isFinite(n) ? "–" : `${(n * 100).toFixed(digits)}%`);
export const time = (t: number | undefined) => (t ? new Date(t).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" }) : "–");
export const clock = (t: number | undefined) => (t ? new Date(t).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" }) : "–");

export function ago(t: number | undefined, now: number) {
  if (!t) return "never";
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86_400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86_400)}d ago`;
}

/** The current time, re-rendering every second: ages and staleness are computed against it. */
export function useNow(ms = 1000) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(id);
  }, [ms]);
  return now;
}

// ---- Notices and actions ----

type Notice = { tone: "error" | "info"; text: string } | null;
export const NoticeContext = createContext<{ notify: (n: Notice) => void }>({ notify: () => {} });

/** Run a mutation from a button: errors become a notice in words a person can act on; success can say so too. */
export function useRun() {
  const { notify } = useContext(NoticeContext);
  const [busy, setBusy] = useState(false);
  const run = async <T,>(fn: () => Promise<T>, success?: string | ((r: T) => string)): Promise<T | undefined> => {
    setBusy(true);
    try {
      const r = await fn();
      if (success) notify({ tone: "info", text: typeof success === "function" ? success(r) : success });
      return r;
    } catch (e) {
      notify({ tone: "error", text: describe(e) });
      return undefined;
    } finally {
      setBusy(false);
    }
  };
  return { run, busy };
}

// ---- Layout ----

export function Page(props: { title: string; outcome: ReactNode; action?: ReactNode; children?: ReactNode; tone?: "ok" | "warn" | "danger" }) {
  return (
    <main className="page">
      <header className={`outcome ${props.tone ?? ""}`}>
        <div>
          <h1>{props.title}</h1>
          <p>{props.outcome}</p>
        </div>
        {props.action && <div className="outcome-action">{props.action}</div>}
      </header>
      {props.children}
    </main>
  );
}

export const Section = (p: { title: string; hint?: ReactNode; children: ReactNode; aside?: ReactNode }) => (
  <section className="section">
    <div className="section-head">
      <h2>{p.title}</h2>
      {p.aside}
    </div>
    {p.hint && <p className="hint">{p.hint}</p>}
    {p.children}
  </section>
);

export const More = (p: { summary: ReactNode; children: ReactNode; open?: boolean }) => (
  <details className="more" open={p.open}>
    <summary>{p.summary}</summary>
    <div className="more-body">{p.children}</div>
  </details>
);

export const Stat = (p: { label: string; value: ReactNode; sub?: ReactNode; tone?: "up" | "down" | "warn" }) => (
  <div className="stat">
    <div className="stat-label">{p.label}</div>
    <div className={`stat-value ${p.tone ?? ""}`}>{p.value}</div>
    {p.sub && <div className="stat-sub">{p.sub}</div>}
  </div>
);

/** A state with its word, never color alone. */
export const Pill = (p: { tone: "ok" | "warn" | "danger" | "neutral" | "info"; children: ReactNode; title?: string }) => (
  <span className={`pill ${p.tone}`} title={p.title}>
    <span className="pill-dot" aria-hidden />
    {p.children}
  </span>
);

export const Empty = (p: { children: ReactNode }) => <div className="empty">{p.children}</div>;

export const Json = (p: { value: unknown }) => <pre className="json">{JSON.stringify(p.value, null, 2)}</pre>;

export const PnL = (p: { value: number; children?: ReactNode }) => (
  <span className={p.value > 0 ? "up" : p.value < 0 ? "down" : ""}>
    {p.children ?? signedMoney(p.value)}
  </span>
);

// ---- Line chart: one series, a crosshair that snaps to the nearest point, a tooltip, and a table view ----

export function LineChart(p: { points: Array<{ t: number; v: number }>; label: string; format?: (v: number) => string; height?: number; baseline?: number }) {
  const fmt = p.format ?? ((v: number) => price(v));
  // Draw at the container's real width, so text and strokes keep their true size.
  // A callback ref: the observed element changes when the empty state gives way to the chart.
  const [el, wrap] = useState<HTMLDivElement | null>(null);
  const [W, setW] = useState(720);
  useEffect(() => {
    if (!el) return;
    const ro = new ResizeObserver(([e]) => e.contentRect.width > 0 && setW(Math.max(280, Math.round(e.contentRect.width))));
    ro.observe(el);
    return () => ro.disconnect();
  }, [el]);
  const H = p.height ?? 220;
  const pad = { l: 84, r: 16, t: 12, b: 26 };
  const [hover, setHover] = useState<number | null>(null);
  const svg = useRef<SVGSVGElement>(null);
  const id = useId();
  const geo = useMemo(() => {
    const pts = p.points.filter((x) => Number.isFinite(x.v));
    if (pts.length < 2) return null;
    const t0 = pts[0].t;
    const t1 = pts[pts.length - 1].t;
    let lo = Math.min(...pts.map((x) => x.v), p.baseline ?? Infinity);
    let hi = Math.max(...pts.map((x) => x.v), p.baseline ?? -Infinity);
    if (lo === hi) {
      lo -= 1;
      hi += 1;
    }
    const m = (hi - lo) * 0.08;
    lo -= m;
    hi += m;
    const x = (t: number) => pad.l + ((t - t0) / Math.max(1, t1 - t0)) * (W - pad.l - pad.r);
    const y = (v: number) => pad.t + (1 - (v - lo) / (hi - lo)) * (H - pad.t - pad.b);
    const ticks = [0, 0.5, 1].map((f) => lo + (hi - lo) * f);
    return { pts, x, y, ticks, t0, t1, d: pts.map((q, i) => `${i ? "L" : "M"}${x(q.t).toFixed(1)},${y(q.v).toFixed(1)}`).join("") };
  }, [p.points, H, p.baseline, W]);

  if (!geo) return <div ref={wrap}><Empty>Not enough data to draw {p.label.toLowerCase()} yet.</Empty></div>;
  const onMove = (e: React.PointerEvent) => {
    const r = svg.current!.getBoundingClientRect();
    const px = ((e.clientX - r.left) / r.width) * W;
    let best = 0;
    for (let i = 1; i < geo.pts.length; i++) if (Math.abs(geo.x(geo.pts[i].t) - px) < Math.abs(geo.x(geo.pts[best].t) - px)) best = i;
    setHover(best);
  };
  const h = hover !== null ? geo.pts[hover] : null;
  return (
    <figure className="chart" aria-labelledby={id}>
      <figcaption id={id} className="sr-only">
        {p.label}
      </figcaption>
      <div className="chart-wrap" ref={wrap}>
        <svg ref={svg} viewBox={`0 0 ${W} ${H}`} width={W} height={H} role="img" aria-label={p.label} onPointerMove={onMove} onPointerLeave={() => setHover(null)} tabIndex={0}
          onKeyDown={(e) => {
            if (e.key === "ArrowRight") setHover((v) => Math.min(geo.pts.length - 1, (v ?? -1) + 1));
            if (e.key === "ArrowLeft") setHover((v) => Math.max(0, (v ?? geo.pts.length) - 1));
          }}>
          {geo.ticks.map((v) => (
            <g key={v}>
              <line className="grid" x1={pad.l} x2={W - pad.r} y1={geo.y(v)} y2={geo.y(v)} />
              <text className="axis" x={pad.l - 8} y={geo.y(v) + 4} textAnchor="end">
                {fmt(v)}
              </text>
            </g>
          ))}
          {p.baseline !== undefined && <line className="baseline" x1={pad.l} x2={W - pad.r} y1={geo.y(p.baseline)} y2={geo.y(p.baseline)} />}
          <text className="axis" x={pad.l} y={H - 6}>{clock(geo.t0)}</text>
          <text className="axis" x={W - pad.r} y={H - 6} textAnchor="end">{clock(geo.t1)}</text>
          <path className="series-line" d={geo.d} />
          {h && (
            <g>
              <line className="crosshair" x1={geo.x(h.t)} x2={geo.x(h.t)} y1={pad.t} y2={H - pad.b} />
              <circle className="series-dot" cx={geo.x(h.t)} cy={geo.y(h.v)} r={4} />
            </g>
          )}
        </svg>
        {h && (
          <div className="tooltip" style={{ left: `${(geo.x(h.t) / W) * 100}%` }}>
            <strong>{fmt(h.v)}</strong>
            <span>{time(h.t)}</span>
          </div>
        )}
      </div>
      <More summary="Show data as a table">
        <table className="table compact">
          <thead><tr><th>Time</th><th className="r">{p.label}</th></tr></thead>
          <tbody>{geo.pts.slice(-200).reverse().map((q) => <tr key={q.t}><td>{time(q.t)}</td><td className="r">{fmt(q.v)}</td></tr>)}</tbody>
        </table>
      </More>
    </figure>
  );
}
