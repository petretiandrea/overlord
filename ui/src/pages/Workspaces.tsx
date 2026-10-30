import { useEffect, useState } from "react";
import { RotateCw } from "lucide-react";
import { api, date, type AgentSession, type Runtime, type Task, type Workspace } from "../api";
import { Badge, Empty, Notice, PageHeader, Panel } from "../components";

type Detail = {
  workspace: Workspace;
  tasks: Task[];
  runtime: Runtime | null;
  agentSessions: AgentSession[];
};

export function WorkspacesPage() {
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [error, setError] = useState("");

  async function refresh() {
    try {
      const rows = await api<Workspace[]>("/workspaces");
      setWorkspaces(rows);
      setSelected((current) =>
        current && rows.some((row) => row.id === current) ? current : (rows[0]?.id ?? null),
      );
    } catch (reason) {
      setError(String(reason));
    }
  }

  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), 5000);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => {
    if (!selected) {
      setDetail(null);
      return;
    }
    let active = true;
    void api<Detail>(`/workspaces/${selected}`)
      .then((value) => {
        if (active) setDetail(value);
      })
      .catch((reason: unknown) => {
        if (active) setError(String(reason));
      });
    return () => {
      active = false;
    };
  }, [selected, workspaces]);

  const ready = workspaces.filter((row) => row.status === "ready").length;
  return (
    <>
      <PageHeader
        eyebrow="AMBIENTI"
        title="Workspace"
        description="Checkout e sessioni agente, con ambiente riutilizzato o sospeso durante l’inattività."
        action={
          <button className="button button-secondary" onClick={() => void refresh()}>
            <RotateCw size={16} /> Aggiorna
          </button>
        }
      />
      <div className="stat-grid">
        <div className="stat-card">
          <span>Workspace</span>
          <strong>{workspaces.length}</strong>
          <small>Totale registrati</small>
        </div>
        <div className="stat-card">
          <span>Disponibili</span>
          <strong>{ready}</strong>
          <small>Worktree conservati</small>
        </div>
        <div className="stat-card">
          <span>Archiviati</span>
          <strong>{workspaces.filter((row) => row.status === "archived").length}</strong>
          <small>Retention completata</small>
        </div>
      </div>
      {error && <Notice tone="error">{error}</Notice>}
      <div className="activity-grid">
        <Panel title="Workspace recenti">
          {workspaces.length ? (
            <div className="task-list">
              {workspaces.map((workspace) => (
                <button
                  className={`task-row ${selected === workspace.id ? "selected" : ""}`}
                  key={workspace.id}
                  onClick={() => setSelected(workspace.id)}
                  aria-pressed={selected === workspace.id}
                >
                  <span className="task-row-top">
                    <strong>{workspace.projectId}</strong>
                    <Badge value={workspace.status} />
                  </span>
                  <span className="task-summary">{workspace.affinityKey ?? workspace.id}</span>
                  <small>{date(workspace.updatedAt)}</small>
                </button>
              ))}
            </div>
          ) : (
            <Empty
              title="Nessun workspace"
              description="Verrà creato al primo task di un progetto."
            />
          )}
        </Panel>
        <Panel title="Risorsa selezionata">
          {detail && detail.workspace.id === selected ? (
            <div className="stack">
              <div className="detail-meta">
                <span>
                  Progetto <strong>{detail.workspace.projectId}</strong>
                </span>
                <span>
                  Stato <strong>{detail.workspace.status}</strong>
                </span>
                <span>
                  Ambiente{" "}
                  <strong>
                    {detail.runtime?.provider ?? "—"} · {detail.runtime?.status ?? "non avviato"}
                  </strong>
                </span>
              </div>
              <div className="info-block">
                <span>ID</span>
                <code>{detail.workspace.id}</code>
              </div>
              <div className="info-block">
                <span>Affinità issue</span>
                <code>{detail.workspace.affinityKey ?? "Nessuna"}</code>
              </div>
              <div className="info-block">
                <span>Worktree</span>
                <code>{detail.workspace.path ?? "Rimosso"}</code>
              </div>
              <h3>Sessioni agente</h3>
              {detail.agentSessions.map((agentSession) => (
                <div className="related-row" key={agentSession.id}>
                  <strong>{agentSession.provider}</strong>
                  <Badge value={agentSession.status} />
                </div>
              ))}
              <h3>Task associati</h3>
              {detail.tasks.length ? (
                detail.tasks.map((task) => (
                  <div className="related-row" key={task.id}>
                    <div>
                      <strong>{task.prompt}</strong>
                      <small>{date(task.updatedAt)}</small>
                    </div>
                    <Badge value={task.status} />
                  </div>
                ))
              ) : (
                <Empty title="Nessun task" description="Questo workspace non ha ancora task." />
              )}
            </div>
          ) : (
            <Empty
              title="Seleziona un workspace"
              description="Dettagli del worktree e task associati compariranno qui."
            />
          )}
        </Panel>
      </div>
    </>
  );
}
