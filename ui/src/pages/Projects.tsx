import { useEffect, useState } from "react";
import type { RepositorySource } from "@overlord/core/domain";
import { api } from "../api";
import { Empty, Notice, PageHeader, Panel } from "../components";
export function ProjectsPage() {
  const [rows, setRows] = useState<RepositorySource[]>([]),
    [query, setQuery] = useState(""),
    [error, setError] = useState(""),
    [loading, setLoading] = useState(true);
  useEffect(() => {
    void api<RepositorySource[]>("/repositories")
      .then(setRows)
      .catch((e) => setError(String(e)))
      .finally(() => setLoading(false));
  }, []);
  return (
    <>
      <PageHeader
        eyebrow="CONFIGURATION"
        title="Accessible repositories"
        description="Repositories the GitHub App can access (managed under Connections). You don't need to register them: name the repository in the request and the agent clones it into its own Work."
      />
      {error && <Notice tone="error">{error}</Notice>}
      <label>
        Search repositories
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="owner/name or part of the name"
        />
      </label>
      <Panel title="Catalog">
        {loading ? (
          <Notice>Loading repositories…</Notice>
        ) : !rows.length ? (
          <Empty
            title="No accessible repositories"
            description="Connect the GitHub App under Connections and grant it access to the repositories you need."
          />
        ) : (
          rows
            .filter((row) => row.fullName.toLowerCase().includes(query.toLowerCase()))
            .map((row) => (
              <article className="orchestration-card" key={row.cloneUrl}>
                <strong>{row.fullName}</strong>
                <p>Default branch: {row.defaultBranch}</p>
                <a href={row.cloneUrl.replace(/\.git$/, "")} target="_blank" rel="noreferrer">
                  Open on GitHub
                </a>
                <p className="helper">
                  Name it in the request or in the rule's references. Ambiguous names require a
                  choice; each Work keeps its own checkout and branch.
                </p>
              </article>
            ))
        )}
      </Panel>
    </>
  );
}
