import { useEffect, useState } from "react";
import {
  Activity,
  Boxes,
  FolderGit2,
  KeyRound,
  Settings2,
  ShieldCheck,
  Bot,
  Coins,
  Workflow,
  Server,
  Rocket,
} from "lucide-react";
import { api, ApiError } from "./api";
import { ActivityPage } from "./pages/Activity";
import { WorkspacesPage } from "./pages/Workspaces";
import { ProjectsPage } from "./pages/Projects";
import { IntegrationsPage } from "./pages/Integrations";
import { AgentsPage } from "./pages/Agents";
import { OrchestrationPage } from "./pages/Orchestration";
import { UsagePage } from "./pages/Usage";
import { AutomationPage } from "./pages/Automation";
import { SetupPage } from "./pages/Setup";

type Page =
  | "dashboard"
  | "workspaces"
  | "projects"
  | "setup"
  | "agents"
  | "environments"
  | "integrations"
  | "automation"
  | "orchestration"
  | "usage";

const navigation = [
  { id: "dashboard", label: "Lavori", icon: Activity, group: "LAVORO" },
  { id: "usage", label: "Costi", icon: Coins, group: "LAVORO" },
  { id: "setup", label: "Configurazione guidata", icon: Rocket, group: "CONFIGURAZIONE" },
  { id: "agents", label: "Agenti", icon: Bot, group: "CONFIGURAZIONE" },
  { id: "environments", label: "Ambienti", icon: Server, group: "CONFIGURAZIONE" },
  { id: "workspaces", label: "File dei lavori", icon: Boxes, group: "CONFIGURAZIONE" },
  { id: "projects", label: "Repository", icon: FolderGit2, group: "CONFIGURAZIONE" },
  { id: "integrations", label: "Connessioni", icon: KeyRound, group: "COLLEGAMENTI" },
  { id: "automation", label: "Automazioni", icon: Workflow, group: "AVVIO AUTOMATICO" },
  { id: "orchestration", label: "Regole Linear", icon: Settings2, group: "AVVIO AUTOMATICO" },
] as const;

function pageFromPath(): Page {
  const path = location.pathname.startsWith("/app/")
    ? location.pathname.slice(5)
    : location.pathname.slice(1);
  return navigation.some((item) => item.id === path) ? (path as Page) : "dashboard";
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
    void api("/engine/status")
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
          <h1>Accedi a Overlord</h1>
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
            OVERLORD<small>AGENTI DI SVILUPPO</small>
          </span>
        </div>
        <nav aria-label="Navigazione principale">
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
              </button>
            </div>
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
          <span>Console</span>
          <span className="topbar-separator">/</span>
          <strong>{navigation.find((item) => item.id === page)?.label}</strong>
          <span className="topbar-right">Overlord</span>
        </div>
        <main id="main" className="main-content" key={page}>
          {page === "dashboard" && <ActivityPage />}
          {page === "orchestration" && <OrchestrationPage view="rules" />}
          {page === "environments" && <OrchestrationPage view="environments" />}
          {page === "workspaces" && <WorkspacesPage />}
          {page === "agents" && <AgentsPage />}
          {page === "setup" && <SetupPage />}
          {page === "usage" && <UsagePage />}
          {page === "automation" && <AutomationPage />}
          {page === "projects" && <ProjectsPage />}
          {page === "integrations" && <IntegrationsPage />}
        </main>
      </div>
    </div>
  );
}
