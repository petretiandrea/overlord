import { useEffect, useState } from "react";
import type { RegistryEntity } from "@overlord/core/domain";
import { api } from "../api";
import { Badge, Empty, Notice, PageHeader, Panel } from "../components";

const COLLECTIONS = ["agents", "skills", "tools"] as const;
type Collection = (typeof COLLECTIONS)[number];

/** The agent registry (ADR 0019): versions of agents, skills and tools, their lifecycle, YAML import and export. */
export function RegistryPage() {
  const [collection, setCollection] = useState<Collection>("agents");
  const [entities, setEntities] = useState<RegistryEntity[]>([]);
  const [yaml, setYaml] = useState("");
  const [exported, setExported] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const load = async (next: Collection = collection) =>
    setEntities((await api<{ entities: RegistryEntity[] }>(`/registry/${next}`)).entities);
  useEffect(() => {
    void load(collection).catch((reason: unknown) => setError(String(reason)));
  }, [collection]);
  async function run(operation: () => Promise<unknown>) {
    setBusy(true);
    setError("");
    try {
      await operation();
      await load();
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusy(false);
    }
  }
  const setState = (entity: RegistryEntity, state: "active" | "retired") =>
    run(() =>
      api(`/registry/${collection}/${encodeURIComponent(entity.id)}/${entity.version}/state`, {
        method: "POST",
        body: JSON.stringify({ state }),
      }),
    );
  async function exportEntity(entity: RegistryEntity) {
    const token = sessionStorage.getItem("overlord-token") ?? "";
    const response = await fetch(
      `/registry/${collection}/${encodeURIComponent(entity.id)}/export?version=${entity.version}`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    setExported(response.ok ? await response.text() : `HTTP ${response.status}`);
  }
  return (
    <>
      <PageHeader
        eyebrow="CONFIGURATION"
        title="Registry"
        description="Agents, skills and tools with immutable versions. A new import is a draft; activate it once its references resolve, retire a version you no longer want chosen. Works that already started keep the version they started with."
      />
      {error && <Notice tone="error">{error}</Notice>}
      <div className="actions-row">
        {COLLECTIONS.map((name) => (
          <button
            className="button"
            key={name}
            aria-pressed={collection === name}
            onClick={() => {
              setExported("");
              setCollection(name);
            }}
          >
            {name}
          </button>
        ))}
      </div>
      <Panel title={collection}>
        {!entities.length && (
          <Empty title="Nothing here" description="Import a YAML document below to add one." />
        )}
        {entities.map((entity) => (
          <div className="orchestration-card" key={`${entity.id}@${entity.version}`}>
            <div className="actions-row">
              <strong>{entity.name}</strong>
              <span>
                {entity.id} · version {entity.version}
              </span>
              <Badge value={entity.state} />
              {entity.kind === "agent" && (
                <small className="helper">
                  {entity.role} · {entity.runtime}
                  {entity.model ? ` · ${entity.model}` : ""}
                </small>
              )}
            </div>
            <div className="actions-row">
              {entity.state === "draft" && (
                <button
                  className="button"
                  disabled={busy}
                  onClick={() => void setState(entity, "active")}
                >
                  Activate
                </button>
              )}
              {entity.state === "active" && (
                <button
                  className="button"
                  disabled={busy}
                  onClick={() => void setState(entity, "retired")}
                >
                  Retire
                </button>
              )}
              <button className="button" disabled={busy} onClick={() => void exportEntity(entity)}>
                Show YAML
              </button>
            </div>
          </div>
        ))}
        {exported && <pre>{exported}</pre>}
      </Panel>
      <Panel title="Import">
        <p className="helper">
          One or more YAML documents, without version or state. Everything is checked first: a bad
          document imports nothing.
        </p>
        <textarea
          rows={10}
          value={yaml}
          onChange={(event) => setYaml(event.target.value)}
          aria-label="YAML documents"
        />
        <button
          className="button"
          disabled={busy || !yaml.trim()}
          onClick={() =>
            void run(async () => {
              await api("/registry/import", { method: "POST", body: JSON.stringify({ yaml }) });
              setYaml("");
            })
          }
        >
          Import as drafts
        </button>
      </Panel>
    </>
  );
}
