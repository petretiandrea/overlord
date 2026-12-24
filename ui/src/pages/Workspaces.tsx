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
        eyebrow="ADVANCED"
        title="Work Files"
        description="Each Work has its own folder with the repositories the agent cloned and its changes. Here you can see what is kept and archive the files of closed Works: archiving deletes nothing, and the files come back on the next execution."
      />
      {error && <Notice tone="error">{error}</Notice>}
      <details>
        <summary>File space for new Works</summary>
        <p className="helper">
          Defines where files are kept, with no mandatory repository links. Each work gets an
          isolated folder; the agent can add zero, one or more repositories during execution.
          Changes apply to new Works.
        </p>
        <div className="actions-row">
          {catalog?.workspaces.map((item) => (
            <button className="button" key={item.id} onClick={() => setDefinition(item)}>
              {item.id} · {item.provider === "directory" ? "Local" : item.provider}
            </button>
          ))}
          <button
            className="button"
            onClick={() =>
              setDefinition({ id: "", version: 1, provider: "directory", isolation: "per_work" })
            }
          >
            New file space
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
            File space name
            <input
              required
              pattern="[A-Za-z0-9_.:-]+"
              value={definition.id}
              onChange={(event) => setDefinition({ ...definition, id: event.target.value })}
            />
          </label>
          <label>
            Where to keep files
            <select
              value={definition.provider ?? "directory"}
              onChange={(event) => setDefinition({ ...definition, provider: event.target.value })}
            >
              <option value="directory">Local · Compose volume</option>
              {catalog?.sshBackends.map((backend) => (
                <option key={backend.id} value={backend.id}>
                  SSH · {backend.id}
                </option>
              ))}
            </select>
          </label>
          <p className="helper">
            Local uses a persistent Compose volume. SSH uses a registered host and requires an
            environment on the same backend. There is no repository field: repositories are selected
            during the Work.
          </p>
          <button className="button button-primary" disabled={busy || !catalog}>
            Save file space
          </button>
        </form>
      </details>
      <label>
        Which files to show
        <select value={filter} onChange={(e) => setFilter(e.target.value)}>
          <option value="ready">Available</option>
          <option value="archived">Archived</option>
          <option value="all">All</option>
        </select>
      </label>
      <p className="helper">
        Available: files ready to resume. Archived: files kept and restored automatically on the
        next execution. All: both categories.
      </p>
      <Panel title="Work Files">
        {!visible.length && (
          <Empty title="No workspaces" description="Files are created on the first execution." />
        )}
        {visible.map((row) => (
          <article className="orchestration-card" key={row.workId}>
            <strong>{row.workspace.definitionId}</strong>{" "}
            <Badge value={row.workspace.state ?? "ready"} />
            <p>
              Work {row.workId} · <Badge value={row.workStatus} />
            </p>
            <p>
              {row.workspace.repositories?.length ?? 0} linked{" "}
              {row.workspace.repositories?.length === 1 ? "repository" : "repositories"}
            </p>
            {row.workspace.repositories?.map((repo) => (
              <div key={repo.id}>
                <strong>{repo.fullName}</strong>
                <p>{repo.branch}</p>
                <code>{repo.directory}</code>
              </div>
            ))}
            <details>
              <summary>File path</summary>
              <code>{row.workspace.artifactRef ?? row.workspace.location}</code>
            </details>
            <p className="helper">
              Archiving is available after the Work closes and its retention period expires, with no
              active environments.
            </p>
            <button
              className="button"
              disabled={busy || !row.retention.archive}
              onClick={() => void archive(row.workId)}
            >
              Archive files
            </button>
          </article>
        ))}
      </Panel>
    </>
  );
}
