import { useEffect, useState } from "react";
import { FolderGit2, Plus, Save } from "lucide-react";
import { api, type Project } from "../api";
import { Empty, Notice, PageHeader, Panel } from "../components";

interface Mapping {
  projectId: string;
  teamId?: string;
  linearProjectId?: string;
}
interface Catalog {
  teams: { id: string; name: string; key?: string }[];
  projects: { id: string; name: string }[];
}

const blank: Project = {
  id: "",
  repository: "",
  baseBranch: "main",
  recipePath: "overlord.yaml",
  maxConcurrentRuns: 1,
};

export function ProjectsPage() {
  const [projects, setProjects] = useState<Project[]>([]);
  const [mappings, setMappings] = useState<Mapping[]>([]);
  const [catalog, setCatalog] = useState<Catalog>({ teams: [], projects: [] });
  const [form, setForm] = useState<Project>(blank);
  const [kind, setKind] = useState<"" | "team" | "project">("");
  const [target, setTarget] = useState("");
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function refresh() {
    try {
      const [nextProjects, nextMappings, nextCatalog] = await Promise.all([
        api<Project[]>("/projects"),
        api<Mapping[]>("/linear/mappings").catch(() => []),
        api<Catalog>("/linear/catalog").catch(() => ({ teams: [], projects: [] })),
      ]);
      setProjects(nextProjects);
      setMappings(nextMappings);
      setCatalog(nextCatalog);
    } catch (reason) {
      setError(String(reason));
    }
  }
  useEffect(() => {
    void refresh();
  }, []);

  function edit(project: Project) {
    setForm(project);
    const mapping = mappings.find((row) => row.projectId === project.id);
    setKind(mapping?.teamId ? "team" : mapping?.linearProjectId ? "project" : "");
    setTarget(mapping?.teamId ?? mapping?.linearProjectId ?? "");
    document.getElementById("project-editor")?.scrollIntoView({ behavior: "smooth" });
  }

  async function save(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    setMessage("");
    try {
      if (kind && !target) throw new Error("Seleziona un team o progetto Linear");
      await api("/projects", { method: "POST", body: JSON.stringify(form) });
      if (kind)
        await api(`/linear/mappings/${encodeURIComponent(form.id)}`, {
          method: "PUT",
          body: JSON.stringify(kind === "team" ? { teamId: target } : { linearProjectId: target }),
        });
      else if (mappings.some((row) => row.projectId === form.id))
        await api(`/linear/mappings/${encodeURIComponent(form.id)}`, { method: "DELETE" });
      setMessage("Progetto salvato.");
      setForm(blank);
      setKind("");
      setTarget("");
      await refresh();
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <PageHeader
        eyebrow="REPOSITORY"
        title="Progetti"
        description="Associa repository, branch e recipe. Linear può scegliere il progetto, ma il core resta indipendente."
        action={
          <button
            className="button button-secondary"
            onClick={() => {
              setForm(blank);
              setKind("");
              setTarget("");
              document.getElementById("project-editor")?.scrollIntoView({ behavior: "smooth" });
            }}
          >
            <Plus size={16} /> Nuovo progetto
          </button>
        }
      />
      {error && <Notice tone="error">{error}</Notice>}
      {message && <Notice tone="success">{message}</Notice>}
      <Panel
        title="Repository registrati"
        action={<span className="count">{projects.length}</span>}
      >
        {projects.length ? (
          <div className="project-grid">
            {projects.map((project) => {
              const mapping = mappings.find((row) => row.projectId === project.id);
              return (
                <button key={project.id} className="project-card" onClick={() => edit(project)}>
                  <span className="project-icon">
                    <FolderGit2 size={21} />
                  </span>
                  <strong>{project.id}</strong>
                  <small>{project.repository}</small>
                  <span className="project-foot">
                    {mapping
                      ? `Linear · ${mapping.teamId ? "team" : "project"}`
                      : "Routing tramite repo:"}
                    <span>Modifica →</span>
                  </span>
                </button>
              );
            })}
          </div>
        ) : (
          <Empty
            title="Nessun progetto"
            description="Aggiungi un repository oppure usa repo: owner/name in un issue Linear."
          />
        )}
      </Panel>
      <section className="panel editor-panel" id="project-editor">
        <div className="panel-heading">
          <h2>
            {projects.some((project) => project.id === form.id)
              ? "Modifica progetto"
              : "Nuovo progetto"}
          </h2>
        </div>
        <form onSubmit={save} className="form-grid">
          <label>
            ID Overlord
            <input
              value={form.id}
              onChange={(event) => setForm({ ...form, id: event.target.value })}
              pattern="[A-Za-z0-9][A-Za-z0-9_-]*"
              required
            />
          </label>
          <label>
            Repository Git
            <input
              value={form.repository}
              onChange={(event) => setForm({ ...form, repository: event.target.value })}
              placeholder="https://github.com/org/repo.git"
              required
            />
          </label>
          <label>
            Branch base
            <input
              value={form.baseBranch}
              onChange={(event) => setForm({ ...form, baseBranch: event.target.value })}
              required
            />
          </label>
          <label>
            Recipe nel repository
            <input
              value={form.recipePath}
              onChange={(event) => setForm({ ...form, recipePath: event.target.value })}
              required
            />
          </label>
          <label>
            Run simultanei
            <input
              type="number"
              min={1}
              value={form.maxConcurrentRuns}
              onChange={(event) =>
                setForm({ ...form, maxConcurrentRuns: Number(event.target.value) })
              }
              required
            />
          </label>
          <label>
            Routing Linear
            <select
              value={kind}
              onChange={(event) => {
                setKind(event.target.value as typeof kind);
                setTarget("");
              }}
            >
              <option value="">Nessuna associazione</option>
              <option value="team">Team</option>
              <option value="project">Progetto Linear</option>
            </select>
          </label>
          {kind && (
            <label>
              {kind === "team" ? "Team Linear" : "Progetto Linear"}
              <select value={target} onChange={(event) => setTarget(event.target.value)} required>
                <option value="">Seleziona…</option>
                {(kind === "team" ? catalog.teams : catalog.projects).map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          <div className="form-actions">
            <button className="button button-primary" disabled={busy}>
              <Save size={16} /> Salva progetto
            </button>
          </div>
        </form>
        <p className="helper">
          Puoi indicare <code>repo: owner/name</code> nell’issue Linear. Se la GitHub App vede il
          repository, Overlord può registrarlo automaticamente.
        </p>
      </section>
    </>
  );
}
