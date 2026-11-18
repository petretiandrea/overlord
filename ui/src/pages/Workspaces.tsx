import { useEffect, useState } from "react";
import type { WorkspaceInstance, WorkspaceDefinition } from "@overlord/core/domain";
import { api } from "../api";
import { Badge, Empty, Notice, PageHeader, Panel } from "../components";
type Row = {
  workId: string;
  workspace: WorkspaceInstance;
  workStatus: string;
  retention: { archive: boolean; reason: string };
};
export function WorkspacesPage() {
  const [rows, setRows] = useState<Row[]>([]);
  const [filter, setFilter] = useState("ready");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [catalog, setCatalog] = useState<{
    revision: number;
    workspaces: WorkspaceDefinition[];
    sshBackends: { id: string }[];
  }>();
  const [definition, setDefinition] = useState<WorkspaceDefinition>({
    id: "",
    version: 1,
    provider: "directory",
    isolation: "per_work",
  });
  async function refresh() {
    setRows(await api<Row[]>("/workspaces"));
    setCatalog(
      (await api<{ configuration: NonNullable<typeof catalog> }>("/orchestration/configuration"))
        .configuration,
    );
  }
  useEffect(() => {
    void refresh().catch((e) => setError(String(e)));
  }, []);
  async function archive(id: string) {
    setBusy(true);
    setError("");
    try {
      await api(`/orchestration/works/${encodeURIComponent(id)}/archive`, {
        method: "POST",
        body: "{}",
      });
      await refresh();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }
  const visible = rows.filter(
    (row) => filter === "all" || (row.workspace.state ?? "ready") === filter,
  );
  return (
    <>
      <PageHeader
        eyebrow="LAVORO"
        title="File dei lavori"
        description="Ogni lavoro ha una cartella propria con i repository scaricati dall'agente e le sue modifiche. Qui vedi cosa è conservato e puoi archiviare i file dei lavori chiusi: l'archivio non cancella nulla e i file tornano alla prossima esecuzione."
      />
      {error && <Notice tone="error">{error}</Notice>}
      <details>
        <summary>Spazio file per nuovi lavori</summary>
        <p className="helper">
          Definisce dove conservare file, senza collegamenti obbligatori a repository. Ogni lavoro
          riceve cartella isolata; agente può aggiungere zero, uno o più repository durante
          esecuzione. Modifiche valgono per nuovi lavori.
        </p>
        <div className="actions-row">
          {catalog?.workspaces.map((item) => (
            <button className="button" key={item.id} onClick={() => setDefinition(item)}>
              {item.id} · {item.provider === "directory" ? "Locale" : item.provider}
            </button>
          ))}
          <button
            className="button"
            onClick={() =>
              setDefinition({ id: "", version: 1, provider: "directory", isolation: "per_work" })
            }
          >
            Nuovo spazio file
          </button>
        </div>
        <form
          className="form-grid"
          onSubmit={(event) => {
            event.preventDefault();
            setBusy(true);
            setError("");
            void api(`/definitions/workspaces/${encodeURIComponent(definition.id)}`, {
              method: "PUT",
              body: JSON.stringify({ expectedRevision: catalog?.revision, definition }),
            })
              .then(refresh)
              .catch((error) => setError(String(error)))
              .finally(() => setBusy(false));
          }}
        >
          <label>
            Nome spazio file
            <input
              required
              pattern="[A-Za-z0-9_.:-]+"
              value={definition.id}
              onChange={(event) => setDefinition({ ...definition, id: event.target.value })}
            />
          </label>
          <label>
            Dove conservare file
            <select
              value={definition.provider ?? "directory"}
              onChange={(event) => setDefinition({ ...definition, provider: event.target.value })}
            >
              <option value="directory">Locale · volume Compose</option>
              {catalog?.sshBackends.map((backend) => (
                <option key={backend.id} value={backend.id}>
                  SSH · {backend.id}
                </option>
              ))}
            </select>
          </label>
          <p className="helper">
            Locale usa volume persistente Compose. SSH usa host registrato e richiede ambiente sullo
            stesso backend. Nessun campo repository: selezione avviene durante lavoro.
          </p>
          <button className="button button-primary" disabled={busy || !catalog}>
            Salva spazio file
          </button>
        </form>
      </details>
      <label>
        Quali file mostrare
        <select value={filter} onChange={(e) => setFilter(e.target.value)}>
          <option value="ready">Disponibili</option>
          <option value="archived">Archiviati</option>
          <option value="all">Tutti</option>
        </select>
      </label>
      <p className="helper">
        Disponibili: file pronti per ripresa. Archiviati: file conservati e ripristinati
        automaticamente alla prossima esecuzione. Tutti: entrambe categorie.
      </p>
      <Panel title="File dei lavori">
        {!visible.length && (
          <Empty
            title="Nessun workspace"
            description="File vengono creati alla prima esecuzione."
          />
        )}
        {visible.map((row) => (
          <article className="orchestration-card" key={row.workId}>
            <strong>{row.workspace.definitionId}</strong>{" "}
            <Badge value={row.workspace.state ?? "ready"} />
            <p>
              Lavoro {row.workId} · <Badge value={row.workStatus} />
            </p>
            <p>{row.workspace.repositories?.length ?? 0} repository collegati</p>
            {row.workspace.repositories?.map((repo) => (
              <div key={repo.id}>
                <strong>{repo.fullName}</strong>
                <p>{repo.branch}</p>
                <code>{repo.directory}</code>
              </div>
            ))}
            <details>
              <summary>Percorso file</summary>
              <code>{row.workspace.artifactRef ?? row.workspace.location}</code>
            </details>
            <p className="helper">
              Archiviazione disponibile dopo chiusura e scadenza conservazione, senza ambienti
              attivi.
            </p>
            <button
              className="button"
              disabled={busy || !row.retention.archive}
              onClick={() => void archive(row.workId)}
            >
              Archivia file
            </button>
          </article>
        ))}
      </Panel>
    </>
  );
}
