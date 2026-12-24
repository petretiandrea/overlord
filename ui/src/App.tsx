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
  StickyNote,
  Library,
  SlidersHorizontal,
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
import { NotesPage } from "./pages/Notes";
import { RegistryPage } from "./pages/Registry";

type Page =
  | "dashboard"
  | "workspaces"
  | "projects"
  | "setup"
  | "agents"
  | "notes"
  | "registry"
  | "environments"
  | "integrations"
  | "automation"
  | "orchestration"
  | "profiles"
  | "usage";

const navigation = [
  { id: "dashboard", label: "Works", icon: Activity, group: "WORK" },
  { id: "usage", label: "Costs", icon: Coins, group: "WORK" },
  { id: "setup", label: "Guided Setup", icon: Rocket, group: "SET UP" },
  { id: "integrations", label: "Connections", icon: KeyRound, group: "SET UP" },
  { id: "agents", label: "Agents", icon: Bot, group: "SET UP" },
  { id: "environments", label: "Environments", icon: Server, group: "SET UP" },
  { id: "profiles", label: "Profiles", icon: SlidersHorizontal, group: "SET UP" },
  { id: "registry", label: "Skills and tools", icon: Library, group: "SET UP" },
  { id: "notes", label: "Notes", icon: StickyNote, group: "SET UP" },
  { id: "workspaces", label: "Work Files", icon: Boxes, group: "ADVANCED" },
  { id: "projects", label: "Repository", icon: FolderGit2, group: "ADVANCED" },
  { id: "orchestration", label: "Intake rules", icon: Settings2, group: "AUTO-START" },
  { id: "automation", label: "Automations", icon: Workflow, group: "AUTO-START" },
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
            ? "Invalid admin token."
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
          <p className="eyebrow">LOCAL ACCESS</p>
          <h1>Sign in to Overlord</h1>
          <p>Enter the admin token shown when Overlord starts.</p>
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
        <p className="login-footnote">Credentials stay in this browser tab.</p>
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
            <ShieldCheck size={21} />
          </span>
          <span>
            OVERLORD<small>DEVELOPMENT AGENTS</small>
          </span>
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
              </button>
            </div>
          ))}
        </nav>
        <div className="sidebar-bottom">
          <span className="online-dot" /> System operational{" "}
          <button
            onClick={() => {
              sessionStorage.removeItem("overlord-token");
              setToken("");
              setDraft("");
              setConnected(false);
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
          <strong>{navigation.find((item) => item.id === page)?.label}</strong>
          <span className="topbar-right">Overlord</span>
        </div>
        <main id="main" className="main-content" key={page}>
          {page === "dashboard" && <ActivityPage />}
          {page === "orchestration" && <OrchestrationPage view="rules" />}
          {page === "profiles" && <OrchestrationPage view="profiles" />}
          {page === "environments" && <OrchestrationPage view="environments" />}
          {page === "workspaces" && <WorkspacesPage />}
          {page === "agents" && <AgentsPage />}
          {page === "registry" && <RegistryPage collections={["skills", "tools"]} />}
          {page === "notes" && <NotesPage />}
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
