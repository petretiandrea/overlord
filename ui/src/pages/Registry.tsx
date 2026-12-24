import { useEffect, useState } from "react";
import type { RegistryEntity } from "@overlord/core/domain";
import { api } from "../api";
import { Badge, Empty, Notice, PageHeader, Panel } from "../components";

const ALL = ["agents", "skills", "tools"] as const;
type Collection = (typeof ALL)[number];
const EXAMPLES: Record<Collection, string> = {
  agents: `kind: agent
id: reviewer
name: Code reviewer
role: reviewer
runtime: claude
instructions: Review the diff for bugs and missing tests. Do not change code.
capabilities: [review]`,
  skills: `kind: skill
id: dependency-update
name: Dependency update
description: How to update a dependency safely
match: "(upgrade|update).*(dependency|package)"
body: Update one package at a time, run the tests after each, and note breaking changes.`,
  tools: `kind: tool
id: docs-search
name: Docs search
toolKind: mcp
server:
  url: https://example.com/mcp
  envRefs: [DOCS_TOKEN]`,
};

/** The agent registry (ADR 0019): versions of agents, skills and tools, their lifecycle, YAML import and export. */
export function RegistryPage({
  collections = ALL,
  embedded = false,
}: {
  collections?: readonly Collection[];
  embedded?: boolean;
}) {
  const [collection, setCollection] = useState<Collection>(collections[0]);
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
      {!embedded && (
        <PageHeader
          eyebrow="SET UP"
          title="Skills and tools"
          description="A skill is a written procedure agents can follow (with a pattern, it is offered when a request matches). A tool is an Overlord tool or an MCP server an agent may use. Both have versions: an import is a draft, activate it to make it usable, retire a version you no longer want chosen. Works already running keep their version."
        />
      )}
      {error && <Notice tone="error">{error}</Notice>}
      <div className="actions-row">
        {collections.length > 1 &&
          collections.map((name) => (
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
          <Empty
            title="Nothing here"
            description="Paste a YAML document below and import it. An example is already filled in."
          />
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
      <Panel
        title={`Add ${collection === "agents" ? "a specialist agent" : collection === "skills" ? "a skill" : "a tool"}`}
      >
        <p className="helper">
          One or more YAML documents, without version or state. Everything is checked first: a bad
          document imports nothing.
        </p>
        <textarea
          rows={10}
          value={yaml || EXAMPLES[collection]}
          onChange={(event) => setYaml(event.target.value)}
          aria-label="YAML documents"
        />
        <button
          className="button"
          disabled={busy}
          onClick={() =>
            void run(async () => {
              await api("/registry/import", {
                method: "POST",
                body: JSON.stringify({ yaml: yaml || EXAMPLES[collection] }),
              });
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
