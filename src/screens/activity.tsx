import { useState } from "react";
import { useQueryState } from "@feltdb/feltkit/react";
import { api } from "../../feltkit/_generated/api";
import type { Screen } from "../App";
import { Empty, Json, More, Page, Section, time } from "../ui";

const SUBJECTS = ["chain", "strategy", "account", "system", "market", "recommendation"] as const;
const LABEL: Record<string, string> = { chain: "Trades", strategy: "Strategies", account: "Accounts", system: "System", market: "Markets", recommendation: "Recommendations" };

export function Activity({ go }: { go: (s: Screen) => void }) {
  const [subject, setSubject] = useState<(typeof SUBJECTS)[number] | "">("");
  const events = useQueryState(api.orders.activity, { limit: 300, ...(subject ? { subject } : {}) }).data ?? [];
  const recs = useQueryState(api.research.list, {}).data ?? [];
  return (
    <Page
      title="Activity"
      outcome={`Every decision, risk verdict, order, fill, position change, configuration change and recommendation, newest first. ${events.length ? `Latest: ${events[0].type} at ${time(events[0].at)}.` : ""}`}
      action={<select value={subject} onChange={(e) => setSubject(e.target.value as typeof subject)} aria-label="Show"><option value="">Everything</option>{SUBJECTS.map((s) => <option key={s} value={s}>{LABEL[s]}</option>)}</select>}
    >
      <Section title="History" hint="A trade's events share one chain: open one to see its whole life.">
        {!events.length ? <Empty>Nothing has happened yet.</Empty> : (
          <ul className="feed">
            {events.map((e) => (
              <li key={e.id}>
                <span className="small muted">{time(e.at)}</span> <strong>{e.type}</strong> <span className="muted small">· {LABEL[e.subjectType]} · by {e.actor}</span>
                {e.subjectType === "chain" && <> · <a href={`#/trading?explain=${e.subjectId}`} onClick={() => go("trading")}>whole trade →</a></>}
                <More summary="Details"><Json value={e.data} /></More>
              </li>
            ))}
          </ul>
        )}
      </Section>
      <Section title="Recommendations" hint="Hypotheses from agents or people, with the evidence they cite. They change nothing by themselves.">
        {!recs.length ? <Empty>None yet. Agents record them through AppPort (recommendations.record).</Empty> : (
          <ul className="feed">
            {recs.map((r) => (
              <li key={r.id}>
                <strong>{r.summary}</strong> <span className="muted small">· {r.kind} · {r.author.type} {r.author.id}{r.model ? ` (${r.model})` : ""} · {r.status}</span>
                <More summary="Rationale and evidence"><p>{r.rationale}</p><Json value={r.cites} /></More>
              </li>
            ))}
          </ul>
        )}
      </Section>
    </Page>
  );
}
