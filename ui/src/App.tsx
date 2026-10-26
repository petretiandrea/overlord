import { useEffect, useState } from "react";
import { Activity, Boxes, FolderGit2, KeyRound, Settings2, ShieldCheck } from "lucide-react";
import { api, ApiError } from "./api";
import { ActivityPage } from "./pages/Activity";
import { WorkspacesPage } from "./pages/Workspaces";
import { ProjectsPage } from "./pages/Projects";
import { IntegrationsPage } from "./pages/Integrations";
import { AgentPage } from "./pages/Agent";

type Page = "dashboard" | "workspaces" | "projects" | "integrations" | "agent";

const navigation = [
  { id: "dashboard", label: "Attività", icon: Activity },
  { id: "workspaces", label: "Workspace", icon: Boxes },
  { id: "projects", label: "Progetti", icon: FolderGit2 },
  { id: "integrations", label: "Integrazioni", icon: KeyRound },
  { id: "agent", label: "Agente", icon: Settings2 },
] as const;

function pageFromPath(): Page {
  const path = location.pathname.startsWith("/app/")
    ? location.pathname.slice(5)
    : location.pathname.slice(1);
  return path === "setup"
    ? "integrations"
    : navigation.some((item) => item.id === path)
      ? (path as Page)
      : "dashboard";
}

export function App() {
  const [page, setPage] = useState<Page>(pageFromPath);
  const [token, setToken] = useState(sessionStorage.getItem("overlord-token") ?? "");
  const [draft, setDraft] = useState(token);
  const [connected, setConnected] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const onPop = () => setPage(pageFromPath());
    addEventListener("popstate", onPop);
    return () => removeEventListener("popstate", onPop);
  }, []);

  useEffect(() => {
    if (!token) return;
    void api("/projects")
      .then(() => {
        setConnected(true);
        setError("");
      })
      .catch((reason: unknown) => {
        setConnected(false);
        setError(
          reason instanceof ApiError && reason.status === 401
            ? "Token amministrativo non valido."
            : String(reason),
        );
      });
  }, [token]);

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
          <ShieldCheck size={36} strokeWidth={1.7} />
          <span>OVERLORD</span>
        </div>
        <form className="login-card" onSubmit={connect}>
          <p className="eyebrow">ACCESSO LOCALE</p>
          <h1>Il controllo dei tuoi agenti, in un posto solo.</h1>
          <p>Inserisci il token amministrativo mostrato all’avvio di Overlord.</p>
          <label htmlFor="token">Token amministrativo</label>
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
            Apri Overlord
          </button>
        </form>
        <p className="login-footnote">Le credenziali restano in questa scheda del browser.</p>
      </main>
    );

  return (
    <div className="app-shell">
      <a className="skip-link" href="#main">
        Vai al contenuto
      </a>
      <aside className="sidebar">
        <div className="brand">
          <span className="brand-mark">
            <ShieldCheck size={21} />
          </span>
          <span>
            OVERLORD<small>CONTROL PLANE</small>
          </span>
        </div>
        <p className="nav-caption">OPERAZIONI</p>
        <nav aria-label="Navigazione principale">
          {navigation.map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              className={`nav-item ${page === id ? "active" : ""}`}
              aria-current={page === id ? "page" : undefined}
              onClick={() => navigate(id)}
            >
              <Icon size={19} strokeWidth={1.8} aria-hidden="true" />
              {label}
            </button>
          ))}
        </nav>
        <div className="sidebar-bottom">
          <span className="online-dot" /> Sistema operativo{" "}
          <button
            onClick={() => {
              sessionStorage.removeItem("overlord-token");
              setToken("");
              setDraft("");
              setConnected(false);
            }}
          >
            Esci
          </button>
        </div>
      </aside>
      <div className="content-shell">
        <div className="topbar">
          <span>Console locale</span>
          <span className="topbar-separator">/</span>
          <strong>{navigation.find((item) => item.id === page)?.label}</strong>
          <span className="topbar-right">Overlord · MVP</span>
        </div>
        <main id="main" className="main-content" key={page}>
          {page === "dashboard" && <ActivityPage />}
          {page === "workspaces" && <WorkspacesPage />}
          {page === "projects" && <ProjectsPage />}
          {page === "integrations" && <IntegrationsPage />}
          {page === "agent" && <AgentPage />}
        </main>
      </div>
    </div>
  );
}
