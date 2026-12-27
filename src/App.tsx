import { useEffect, useRef, useState } from "react";
import { useConnectionState, useQueryState, useSession } from "@feltdb/feltkit/react";
import { api } from "../feltkit/_generated/api";
import { can } from "../shared/rules";
import { ThemeToggle } from "./theme";
import { NoticeContext } from "./ui";
import { Overview } from "./screens/overview";
import { Markets } from "./screens/markets";
import { Strategies } from "./screens/strategies";
import { Trading } from "./screens/trading";
import { Automation } from "./screens/automation";
import { Analytics } from "./screens/analytics";
import { Connections } from "./screens/connections";
import { Activity } from "./screens/activity";

const SCREENS = [
  ["overview", "Overview"],
  ["markets", "Markets"],
  ["strategies", "Strategies"],
  ["trading", "Trading"],
  ["automation", "Automation"],
  ["analytics", "Analytics"],
  ["connections", "Connections"],
  ["activity", "Activity"],
] as const;
export type Screen = (typeof SCREENS)[number][0];

/** What the signed-in person may do: a hint for the screens. The server decides on every call. */
export type Perms = (p: string) => boolean;

const fromHash = (): Screen => {
  const h = location.hash.replace(/^#\/?/, "").split("?")[0] as Screen;
  return SCREENS.some(([k]) => k === h) ? h : "overview";
};

export function App() {
  const { session, signInAsDevUser, signOut } = useSession();
  const live = useConnectionState();
  const [screen, setScreen] = useState<Screen>(fromHash());
  const [notice, setNotice] = useState<{ tone: "error" | "info"; text: string } | null>(null);
  const principal = session?.principal ?? null;
  const perms: Perms = (p) => can(session?.permissions ?? [], p);

  const tried = useRef(false);
  useEffect(() => {
    if (session && !principal && session.devUsers.length && !tried.current) {
      tried.current = true;
      void signInAsDevUser(session.devUsers[0]!.id);
    }
  }, [session, principal, signInAsDevUser]);
  useEffect(() => {
    const on = () => setScreen(fromHash());
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(null), notice.tone === "error" ? 9000 : 5000);
    return () => clearTimeout(t);
  }, [notice]);

  const go = (s: Screen) => {
    location.hash = `/${s}`;
    setScreen(s);
  };
  const controls = useQueryState(api.portfolio.getControls, principal ? {} : "skip");

  return (
    <NoticeContext.Provider value={{ notify: setNotice }}>
      <div className="shell">
        <header className="topbar">
          <div className="brand">
            <span className="logo" aria-hidden>◆</span>
            <span className="brand-name">Trading Engine</span>
            {session && !session.environment.production && <span className="env">{session.environment.name}</span>}
          </div>
          <div className="topbar-right">
            <span className={`live ${live ? "on" : ""}`} title={live ? "Live: every change appears as it happens" : "Connecting to the change stream"}>
              <span className="dot" /> {live ? "Live" : "Connecting"}
            </span>
            {session && session.devUsers.length > 0 && (
              <select value={principal?.id ?? ""} aria-label="Signed in as" onChange={(e) => (e.target.value ? void signInAsDevUser(e.target.value) : void signOut())}>
                <option value="">Signed out</option>
                {session.devUsers.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.name} · {u.roles.join(", ")}
                  </option>
                ))}
              </select>
            )}
            {principal && !session?.devUsers.length && (
              <button className="ghost" onClick={() => void signOut()}>
                Sign out
              </button>
            )}
            <ThemeToggle />
          </div>
        </header>
        {controls.data?.tradingHalted && (
          <div className="banner danger" role="alert">
            <strong>Trading is halted.</strong> No new orders are accepted. {controls.data.haltReason ? `Reason: ${controls.data.haltReason}.` : ""}{" "}
            <a href="#/automation">Automation</a> resumes it.
          </div>
        )}
        {notice && (
          <div className={`notice ${notice.tone}`} role={notice.tone === "error" ? "alert" : "status"} onClick={() => setNotice(null)}>
            {notice.text}
          </div>
        )}
        {!principal ? (
          <main className="page">
            <div className="empty">Sign in to see the desk. People get access from whoever operates this deployment.</div>
          </main>
        ) : (
          <div className="layout">
            <nav className="nav" aria-label="Sections">
              {SCREENS.map(([key, label]) => (
                <a key={key} href={`#/${key}`} className={screen === key ? "active" : ""} aria-current={screen === key ? "page" : undefined} onClick={(e) => (e.preventDefault(), go(key))}>
                  {label}
                </a>
              ))}
            </nav>
            {screen === "overview" && <Overview go={go} perms={perms} />}
            {screen === "markets" && <Markets />}
            {screen === "strategies" && <Strategies perms={perms} go={go} />}
            {screen === "trading" && <Trading perms={perms} />}
            {screen === "automation" && <Automation perms={perms} />}
            {screen === "analytics" && <Analytics />}
            {screen === "connections" && <Connections />}
            {screen === "activity" && <Activity go={go} />}
          </div>
        )}
      </div>
    </NoticeContext.Provider>
  );
}
