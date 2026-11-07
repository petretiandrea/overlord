import { useEffect, useState } from "react";
import { ArrowUpRight, RotateCw, Send, Square } from "lucide-react";
import {
  api,
  date,
  type AgentSession,
  type Project,
  type Runtime,
  type Task,
  type TaskEvent,
  type Workspace,
} from "../api";
import { Badge, Empty, Notice, PageHeader, Panel } from "../components";
import { AgentActions } from "../AgentActions";

type Detail = Task & {
  runs: { id: string; status: string; prompt: string }[];
  workspaceDetails: Workspace;
  runtime: Runtime | null;
  agentSession: AgentSession | null;
};

const stages: Record<string, string> = {
  "repository.prepare": "Preparazione repository",
  "repository.clone": "Clonazione repository",
  "repository.fetch": "Aggiornamento repository",
  "workspace.create": "Creazione worktree",
  "workspace.reuse": "Riuso del worktree",
  "repository.ready": "Repository pronto",
  "recipe.ready": "Recipe pronta",
  "environment.start": "Avvio ambiente",
  "container.credentials": "Credenziali container",
  "container.skills": "Skill Codex disponibili",
  "container.resume": "Ripresa container",
  "container.up": "Creazione container",
  "container.ready": "Container pronto",
  "environment.ready": "Ambiente pronto",
  "agent.start": "Agente in esecuzione",
  "agent.ready": "Agente completato",
  "checks.start": "Verifiche in esecuzione",
  "checks.ready": "Verifiche completate",
};

function eventTitle(event: TaskEvent): string {
  if (event.type === "agent.selection") {
    try {
      const choice = JSON.parse(event.body) as {
        provider?: string;
        model?: string | null;
        effort?: string | null;
        validated?: boolean;
      };
      return `${choice.provider ?? "Agente"} · ${choice.model ?? "default"} · effort ${choice.effort ?? "default"}${choice.validated === false ? " · catalogo non verificato" : ""}`;
    } catch {
      return "Selezione modello";
    }
  }
  if (event.type === "run.progress") {
    if (event.body.startsWith("container.provisioning:"))
      return `Preparazione container · ${event.body.split(":")[1]} s`;
    return stages[event.body] ?? event.body;
  }
  if (event.type === "agent.event") {
    try {
      const item = JSON.parse(event.body) as { type?: string; item?: { type?: string } };
      return `Agente · ${item.item?.type ?? item.type ?? "evento"}`;
    } catch {
      return "Agente · evento";
    }
  }
  return (
    (
      {
        "task.queued": "Task accodato",
        "run.started": "Run avviata",
        "run.completed": "Run completata",
        "run.failed": "Run fallita",
        "run.warning": "Avviso",
        "runtime.ready": "Ambiente pronto",
        "runtime.placement": "Ambiente selezionato",
        "agent.selection": "Selezione modello",
        "runtime.failed": "Ambiente fallito",
        "runtime.suspended": "Container sospeso",
        "runtime.stopped": "Container fermato",
        "workspace.archived": "Workspace archiviato",
        "artifact.pr": "Pull request",
      } as Record<string, string>
    )[event.type] ?? event.type
  );
}

export function ActivityPage() {
  const [tasks, setTasks] = useState<Task[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [events, setEvents] = useState<TaskEvent[]>([]);
  const [projectId, setProjectId] = useState("");
  const [prompt, setPrompt] = useState("");
  const [catalog, setCatalog] = useState<
    { id: string; efforts: string[]; defaultEffort: string | null; isDefault: boolean }[]
  >([]);
  const [modelChoice, setModelChoice] = useState("");
  const [effortChoice, setEffortChoice] = useState("");
  const [followup, setFollowup] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function refresh() {
    try {
      const [nextTasks, nextProjects] = await Promise.all([
        api<Task[]>("/tasks"),
        api<Project[]>("/projects"),
      ]);
      setTasks(nextTasks);
      setProjects(nextProjects);
      setProjectId((current) => current || nextProjects[0]?.id || "");
      setSelected((current) =>
        current && nextTasks.some((task) => task.id === current)
          ? current
          : (nextTasks[0]?.id ?? null),
      );
    } catch (reason) {
      setError(String(reason));
    }
  }

  useEffect(() => {
    void refresh();
    void api<{ models: typeof catalog }>("/agent/models")
      .then((result) => setCatalog(result.models))
      .catch(() => setCatalog([]));
    const interval = setInterval(() => void refresh(), 4000);
    return () => clearInterval(interval);
  }, []);

  useEffect(() => {
    if (!selected) {
      setDetail(null);
      setEvents([]);
      return;
    }
    let current = true;
    let cursor = 0;
    let loading = false;
    setDetail(null);
    setEvents([]);
    const load = async () => {
      if (loading) return;
      loading = true;
      try {
        const [nextDetail, nextEvents] = await Promise.all([
          api<Detail>(`/tasks/${selected}`),
          api<TaskEvent[]>(`/tasks/${selected}/events?after=${cursor}`),
        ]);
        if (current) {
          setDetail(nextDetail);
          if (nextEvents.length) {
            cursor = nextEvents.at(-1)!.id;
            setEvents((previous) => [...previous, ...nextEvents].slice(-500));
          }
        }
      } catch (reason) {
        if (current) setError(String(reason));
      } finally {
        loading = false;
      }
    };
    void load();
    const interval = setInterval(() => void load(), 3000);
    return () => {
      current = false;
      clearInterval(interval);
    };
  }, [selected]);

  async function createTask(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const task = await api<Task>("/tasks", {
        method: "POST",
        body: JSON.stringify({
          projectId,
          prompt,
          ...(modelChoice || effortChoice
            ? {
                agentSelection: {
                  provider: "codex",
                  ...(modelChoice ? { model: modelChoice } : {}),
                  ...(effortChoice ? { effort: effortChoice } : {}),
                },
              }
            : {}),
        }),
      });
      setPrompt("");
      setSelected(task.id);
      await refresh();
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusy(false);
    }
  }

  async function sendFollowup(event: React.FormEvent) {
    event.preventDefault();
    if (!selected) return;
    setBusy(true);
    setError("");
    try {
      await api(`/tasks/${selected}/instructions`, {
        method: "POST",
        body: JSON.stringify({ prompt: followup }),
      });
      setFollowup("");
      await refresh();
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusy(false);
    }
  }

  async function cancel() {
    if (!selected) return;
    setBusy(true);
    try {
      await api(`/tasks/${selected}/cancel`, { method: "POST" });
      await refresh();
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusy(false);
    }
  }

  async function stopTurn() {
    if (!selected) return;
    setBusy(true);
    setError("");
    try {
      await api(`/tasks/${selected}/turn/stop`, { method: "POST" });
      await refresh();
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusy(false);
    }
  }

  const active = tasks.filter(
    (task) => task.status === "running" || task.status === "queued",
  ).length;
  const failed = tasks.filter((task) => task.status === "failed").length;
  const actions = events.filter((event) => event.type === "agent.action");
  const operationalEvents = events.filter(
    (event) => event.type !== "agent.event" && event.type !== "agent.action",
  );
  const chosenModel =
    modelChoice === "default"
      ? catalog.find((model) => model.isDefault)
      : catalog.find((model) => model.id === modelChoice);
  const availableEfforts = chosenModel?.efforts.length
    ? chosenModel.efforts
    : [...new Set(catalog.flatMap((model) => model.efforts))];
  return (
    <>
      <PageHeader
        eyebrow="PANORAMICA"
        title="Attività"
        description="Segui ogni task dalla preparazione del workspace fino al risultato dell’agente."
        action={
          <button className="button button-secondary" onClick={() => void refresh()}>
            <RotateCw size={16} /> Aggiorna
          </button>
        }
      />
      <div className="stat-grid">
        <div className="stat-card">
          <span>Task totali</span>
          <strong>{tasks.length}</strong>
          <small>Run tracciate da Overlord</small>
        </div>
        <div className="stat-card">
          <span>In corso</span>
          <strong>{active}</strong>
          <small>In esecuzione o in coda</small>
        </div>
        <div className="stat-card">
          <span>Falliti</span>
          <strong>{failed}</strong>
          <small>Richiedono attenzione</small>
        </div>
      </div>
      {error && <Notice tone="error">{error}</Notice>}
      <div className="activity-grid">
        <div className="stack">
          <Panel title="Nuovo task">
            <form className="stack compact" onSubmit={createTask}>
              <label>
                Progetto
                <select
                  value={projectId}
                  onChange={(event) => setProjectId(event.target.value)}
                  required
                >
                  {projects.map((project) => (
                    <option key={project.id} value={project.id}>
                      {project.id}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Richiesta
                <textarea
                  value={prompt}
                  onChange={(event) => setPrompt(event.target.value)}
                  rows={3}
                  placeholder="Descrivi il lavoro da svolgere"
                  required
                />
              </label>
              <label>
                Modello Codex
                <select
                  value={modelChoice}
                  onChange={(event) => {
                    setModelChoice(event.target.value);
                    setEffortChoice("");
                  }}
                >
                  <option value="">Recipe o provider default</option>
                  <option value="default">Provider default</option>
                  {catalog.map((model) => (
                    <option key={model.id} value={model.id}>
                      {model.id}
                      {model.isDefault ? " · default" : ""}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Effort Codex
                <select
                  value={effortChoice}
                  onChange={(event) => setEffortChoice(event.target.value)}
                >
                  <option value="">Recipe o provider default</option>
                  <option value="default">Provider default</option>
                  {availableEfforts.map((effort) => (
                    <option key={effort} value={effort}>
                      {effort}
                    </option>
                  ))}
                </select>
              </label>
              <p className="helper">
                Catalogo host come anteprima. Overlord verifica modello ed effort nel runtime del
                task.
              </p>
              <button className="button button-primary" disabled={busy || !projects.length}>
                <Send size={16} /> Invia task
              </button>
            </form>
          </Panel>
          <Panel title="Task recenti" action={<span className="count">{tasks.length}</span>}>
            {tasks.length ? (
              <div className="task-list">
                {tasks.map((task) => (
                  <button
                    key={task.id}
                    className={`task-row ${selected === task.id ? "selected" : ""}`}
                    onClick={() => setSelected(task.id)}
                    aria-pressed={selected === task.id}
                  >
                    <span className="task-row-top">
                      <strong>{task.projectId}</strong>
                      <Badge value={task.workState ?? task.status} />
                    </span>
                    <span className="task-summary">{task.prompt}</span>
                    <small>
                      {date(task.updatedAt)} · {task.sourceType}
                    </small>
                  </button>
                ))}
              </div>
            ) : (
              <Empty
                title="Nessun task"
                description="Crea un task qui sopra o delega un issue da Linear."
              />
            )}
          </Panel>
        </div>
        <div className="stack">
          {detail ? (
            <>
              <Panel
                title="Dettaglio task"
                action={<Badge value={detail.workState ?? detail.status} />}
              >
                <div className="detail-meta">
                  <span>
                    Progetto <strong>{detail.projectId}</strong>
                  </span>
                  <span>
                    Origine <strong>{detail.sourceType}</strong>
                  </span>
                  <span>
                    Run <strong>{detail.runs.length}</strong>
                  </span>
                </div>
                <p className="task-prompt">{detail.prompt}</p>
                {detail.workState === "reconnecting" || detail.workState === "needs_attention" ? (
                  <Notice tone="error">{detail.workReason}</Notice>
                ) : null}
                <div className="detail-meta">
                  <span>
                    Workspace <strong>{detail.workspaceDetails?.status ?? "—"}</strong>
                  </span>
                  <span>
                    Ambiente{" "}
                    <strong>
                      {detail.runtime?.provider ?? "—"} · {detail.runtime?.status ?? "non avviato"}
                    </strong>
                  </span>
                  <span>
                    Agente{" "}
                    <strong>
                      {detail.agentSession?.provider ?? "—"} · {detail.agentSession?.status ?? "—"}
                    </strong>
                  </span>
                </div>
                {detail.result && (
                  <div className="result-box">
                    <strong>Risultato</strong>
                    <p>{detail.result}</p>
                  </div>
                )}
                {detail.error && <Notice tone="error">{detail.error}</Notice>}
                <div className="actions-row">
                  {detail.status === "running" && detail.agentSession?.status === "running" ? (
                    <button
                      className="button button-secondary"
                      onClick={() => void stopTurn()}
                      disabled={busy}
                    >
                      <Square size={15} /> Ferma turno
                    </button>
                  ) : null}
                  {detail.status === "running" || detail.status === "queued" ? (
                    <button
                      className="button button-danger"
                      onClick={() => void cancel()}
                      disabled={busy}
                    >
                      <Square size={15} /> Annulla task
                    </button>
                  ) : null}
                </div>
                {detail.workspaceDetails?.status !== "archived" && (
                  <form className="followup-form" onSubmit={sendFollowup}>
                    <label htmlFor="followup">Nuova istruzione</label>
                    <div>
                      <input
                        id="followup"
                        value={followup}
                        onChange={(event) => setFollowup(event.target.value)}
                        placeholder="Chiedi una modifica o un approfondimento"
                        required
                      />
                      <button className="button button-primary" disabled={busy}>
                        <Send size={16} /> Invia
                      </button>
                    </div>
                  </form>
                )}
              </Panel>
              <Panel
                title="Azioni agente"
                action={<span className="count">{actions.length} azioni</span>}
              >
                <AgentActions records={actions} />
              </Panel>
              <Panel
                title="Cronologia"
                action={<span className="count">{operationalEvents.length} eventi</span>}
              >
                {operationalEvents.length ? (
                  <ol className="timeline">
                    {[...operationalEvents].reverse().map((event) => (
                      <li key={event.id}>
                        <span
                          className={`timeline-dot ${event.type.includes("failed") ? "failure" : ""}`}
                        />
                        <div>
                          <div className="event-top">
                            <strong>{eventTitle(event)}</strong>
                            <time>{date(event.createdAt)}</time>
                          </div>
                          {event.type === "artifact.pr" &&
                          /^https:\/\/[^/]+\/.+/.test(event.body) ? (
                            <a href={event.body} target="_blank" rel="noopener noreferrer">
                              Apri pull request <ArrowUpRight size={14} />
                            </a>
                          ) : event.body && event.type !== "run.progress" ? (
                            <details>
                              <summary>Dettagli</summary>
                              <pre>{event.body}</pre>
                            </details>
                          ) : null}
                        </div>
                      </li>
                    ))}
                  </ol>
                ) : (
                  <Empty
                    title="Nessun evento"
                    description="La cronologia comparirà quando il task partirà."
                  />
                )}
              </Panel>
            </>
          ) : (
            <Panel title="Dettaglio task">
              <Empty
                title="Seleziona un task"
                description="Scegli un task a sinistra per vedere workspace, run e cronologia."
              />
            </Panel>
          )}
        </div>
      </div>
    </>
  );
}
