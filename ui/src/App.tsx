import { lazy, Suspense, useEffect, useState } from "react";
import { BookOpen, Bot, CircleHelp, KeyRound, LayoutGrid, Settings2, Users } from "lucide-react";
import { api, ApiError, onUnauthorized } from "./api";
import { useBoard, waitingCount } from "./board";
import { BrandMark } from "./components";
import { usePoll } from "./poll";
import { readSystemHealth, systemStatus } from "./status";
import { ActivityPage } from "./pages/Activity";
import { IntegrationsPage } from "./pages/Integrations";
import { AgentsHub } from "./pages/AgentsHub";
import { OrchestrationPage } from "./pages/Orchestration";
import { SettingsPage } from "./pages/Settings";
import { SetupPage } from "./pages/Setup";
import { HowItWorksPage } from "./pages/HowItWorks";

/** The manual and its renderer load only when it is opened. */
const DocsPage = lazy(() =>
  import("./pages/Docs").then((module) => ({ default: module.DocsPage })),
);

type Page =
  | "dashboard"
  | "setup"
  | "agents"
  | "integrations"
  | "teams"
  | "settings"
  | "how-it-works"
  | "docs";

/** `dashboard` keeps its path: links already sent to Linear point at /app/dashboard?work=<id>. */
const navigation = [
  { id: "dashboard", label: "Board", icon: LayoutGrid, group: "Work" },
  { id: "integrations", label: "Integrations", icon: KeyRound, group: "Set up" },
  { id: "agents", label: "Agents", icon: Bot, group: "Set up" },
  { id: "teams", label: "Teams", icon: Users, group: "Set up" },
  { id: "settings", label: "Settings", icon: Settings2, group: "Set up" },
  { id: "how-it-works", label: "How it works", icon: CircleHelp, group: "Help" },
  { id: "docs", label: "Manual", icon: BookOpen, group: "Help" },
] as const;

function pageFromPath(): Page {
  const path = location.pathname.startsWith("/app/")
    ? location.pathname.slice(5)
    : location.pathname.slice(1);
  // The manual keeps its page in the rest of the path: /app/docs/architecture.
  if (path === "docs" || path.startsWith("docs/")) return "docs";
  return navigation.some((item) => item.id === path) || path === "setup"
    ? (path as Page)
    : "dashboard";
}

/** Set by the server when an SSO sign-in does not end in a session. */
function loginError(): string {
  const reason = new URLSearchParams(location.search).get("login_error");
  if (reason === "denied") return "This account is not allowed to use Overlord.";
  return reason ? "Single sign-on failed. Try again or check the controller log." : "";
}

export function App() {
  const [page, setPage] = useState<Page>(pageFromPath);
  const [token, setToken] = useState(sessionStorage.getItem("overlord-token") ?? "");
  const [draft, setDraft] = useState(token);
  const [connected, setConnected] = useState(false);
  const [error, setError] = useState(loginError);
  const [sso, setSso] = useState(false);
  const board = useBoard(connected);
  const waiting = waitingCount(board.data ?? []);
  const health = usePoll(connected ? "system" : null, readSystemHealth, { intervalMs: 10_000 });
  const status = systemStatus(health);

  function signedOut(message: string) {
    sessionStorage.removeItem("overlord-token");
    setToken("");
    setDraft("");
    setConnected(false);
    setError(message);
  }

  useEffect(() => {
    if (connected) return onUnauthorized(() => signedOut("Your session ended. Sign in again."));
  }, [connected]);

  useEffect(() => {
    const onPop = () => setPage(pageFromPath());
    addEventListener("popstate", onPop);
    return () => removeEventListener("popstate", onPop);
  }, []);

  useEffect(() => {
    void api<{ oidc: boolean }>("/auth/config")
      .then(({ oidc }) => setSso(oidc))
      .catch(() => setSso(false));
  }, []);

  useEffect(() => {
    if (!token && !sso) return;
    void api("/engine/status")
      .then(() => {
        setConnected(true);
        setError("");
      })
      .catch((reason: unknown) => {
        setConnected(false);
        // Without a token this only checked for an SSO session: no session is not an error.
        if (!token && reason instanceof ApiError && reason.status === 401) return;
        setError(
          reason instanceof ApiError && reason.status === 401
            ? "Invalid admin token."
            : String(reason),
        );
      });
  }, [token, sso]);

  function navigate(next: Page) {
    history.pushState(null, "", `/app/${next}`);
    setPage(next);
  }

  function connect(event: React.FormEvent) {
    event.preventDefault();
    sessionStorage.setItem("overlord-token", draft.trim());
    setToken(draft.trim());
  }

  if (!connected)
    return (
      <main className="login-page">
        <div className="login-brand">
          <BrandMark size={28} />
          <span>Overlord</span>
        </div>
        <form className="login-card" onSubmit={connect}>
          <h1>Sign in to Overlord</h1>
          {sso ? (
            <>
              <p>Use your single sign-on account, or the admin token.</p>
              <a
                className="button button-primary"
                href={`/auth/login?returnTo=${encodeURIComponent(location.pathname + location.search)}`}
              >
                Sign in with SSO
              </a>
            </>
          ) : (
            <p>Enter the admin token shown when Overlord starts.</p>
          )}
          <label htmlFor="token">Admin token</label>
          <input
            id="token"
            type="password"
            autoComplete="off"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            required
          />
          {error && (
            <p className="form-error" role="alert">
              {error}
            </p>
          )}
          <button className="button button-primary" type="submit">
            Open Overlord
          </button>
        </form>
        <p className="login-footnote">The admin token stays in this browser tab.</p>
      </main>
    );

  return (
    <div className="app-shell">
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <aside className="sidebar">
        <div className="brand">
          <span className="brand-mark">
            <BrandMark size={20} />
          </span>
          <span>Overlord</span>
        </div>
        <nav aria-label="Main navigation">
          {navigation.map(({ id, label, icon: Icon, group }, index) => (
            <div key={id} className="nav-entry">
              {group !== navigation[index - 1]?.group && <p className="nav-caption">{group}</p>}
              <button
                className={`nav-item ${page === id ? "active" : ""}`}
                aria-current={page === id ? "page" : undefined}
                onClick={() => navigate(id)}
              >
                <Icon size={19} strokeWidth={1.8} aria-hidden="true" />
                {label}
                {id === "dashboard" && waiting > 0 && (
                  <span className="nav-need" aria-label={`${waiting} waiting for you`}>
                    {waiting}
                  </span>
                )}
              </button>
            </div>
          ))}
        </nav>
        <div className="sidebar-bottom">
          <span className={`status-dot status-${status.tone}`} aria-hidden="true" />
          <span role="status">{status.label}</span>
          <button
            onClick={async () => {
              // End the session first, or the next status check could still find it.
              if (sso) await api("/auth/logout", { method: "POST" }).catch(() => {});
              signedOut("");
            }}
          >
            Sign out
          </button>
        </div>
      </aside>
      <div className="content-shell">
        <div className="topbar">
          <span>Console</span>
          <span className="topbar-separator">/</span>
          <strong>{navigation.find((item) => item.id === page)?.label ?? "Guided setup"}</strong>
          <span className="topbar-right">Overlord</span>
        </div>
        <main id="main" className="main-content" key={page}>
          {page === "dashboard" && <ActivityPage board={board} />}
          {page === "integrations" && <IntegrationsPage />}
          {page === "agents" && <AgentsHub />}
          {page === "teams" && <OrchestrationPage view="profiles" />}
          {page === "settings" && <SettingsPage />}
          {page === "setup" && <SetupPage />}
          {page === "how-it-works" && <HowItWorksPage />}
          {page === "docs" && (
            <Suspense fallback={<p role="status">Loading the manual…</p>}>
              <DocsPage />
            </Suspense>
          )}
        </main>
      </div>
    </div>
  );
}
