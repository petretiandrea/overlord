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
        eyebrow="GITHUB"
        title="Repository accessibili"
        description="Catalogo fornito dalla GitHub App. Nessuna registrazione manuale: agente può cercare e collegare repository durante lavoro."
      />
      {error && <Notice tone="error">{error}</Notice>}
      <label>
        Cerca repository
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="owner/nome oppure parte del nome"
        />
      </label>
      <Panel title="Catalogo">
        {loading ? (
          <Notice>Caricamento repository…</Notice>
        ) : !rows.length ? (
          <Empty
            title="Nessun repository accessibile"
            description="Collega GitHub App in Integrazioni e concedi accesso ai repository necessari."
          />
        ) : (
          rows
            .filter((row) => row.fullName.toLowerCase().includes(query.toLowerCase()))
            .map((row) => (
              <article className="orchestration-card" key={row.cloneUrl}>
                <strong>{row.fullName}</strong>
                <p>Branch predefinito: {row.defaultBranch}</p>
                <a href={row.cloneUrl.replace(/\.git$/, "")} target="_blank" rel="noreferrer">
                  Apri su GitHub
                </a>
                <p className="helper">
                  Indica nome nella richiesta o nei riferimenti della regola. Ambiguità richiedono
                  scelta; ogni lavoro conserva checkout e branch propri.
                </p>
              </article>
            ))
        )}
      </Panel>
    </>
  );
}
