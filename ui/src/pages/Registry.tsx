import { useEffect, useState } from "react";
import type { RegistryAgent, RegistryEntity, RegistrySkill } from "@overlord/core/domain";
import { api, authHeaders } from "../api";
import { Badge, Empty, Notice, PageHeader, Panel } from "../components";
import { SkillImportPanel } from "./SkillImport";
import { BuiltinTools } from "./BuiltinTools";

const ALL = ["agents", "skills", "tools"] as const;
type Collection = (typeof ALL)[number];
const EXAMPLES: Record<Collection, string> = {
  agents: `kind: agent
id: reviewer
name: Code reviewer
role: reviewer
runtime: codex
instructions: Review the diff for bugs and missing tests. Do not change code.
capabilities: [review]`,
  skills: `kind: skill
id: dependency-update
name: Dependency update
description: How to update a dependency safely
match: "(upgrade|update).*(dependency|package)"
body: Update one package at a time, run the tests after each, and note breaking changes.`,
  tools: `# MCP tools are not delivered to agents yet: an agent that lists one cannot be activated.
kind: tool
id: docs-search
name: Docs search
toolKind: mcp
server:
  url: https://example.com/mcp
  envRefs: [DOCS_TOKEN]`,
};

/** Who gets a skill: the agents that list it (the newest version of each), or everyone through its pattern. */
function usedBy(skill: RegistrySkill, agents: readonly RegistryAgent[]): string {
  const newest = new Map<string, RegistryAgent>();
  for (const agent of agents)
    if (agent.state !== "retired" && (newest.get(agent.id)?.version ?? 0) < agent.version)
      newest.set(agent.id, agent);
  const names = [...newest.values()]
    .filter((agent) => agent.skills.some((ref) => ref.id === skill.id))
    .map((agent) => agent.name);
  const everyone = skill.match ? "offered to every agent when a request matches" : "";
  const own = names.length ? `used by ${names.join(", ")}` : "not given to any agent yet";
  return everyone && names.length ? `${own}; ${everyone}` : everyone || own;
}

/** The agent registry (ADR 0019): versions of agents, skills and tools, their lifecycle, YAML import and export. */
export function RegistryPage({
  collections = ALL,
  embedded = false,
  only,
  onChanged,
}: {
  collections?: readonly Collection[];
  embedded?: boolean;
  /** List the versions of this id only. */
  only?: string;
  onChanged?: () => unknown;
}) {
  const [collection, setCollection] = useState<Collection>(collections[0]);
  const [entities, setEntities] = useState<RegistryEntity[]>([]);
  const [yaml, setYaml] = useState("");
  const [exported, setExported] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [filter, setFilter] = useState("");
  const [agents, setAgents] = useState<RegistryAgent[]>([]);
  const load = async (next: Collection = collection) => {
    const all = (await api<{ entities: RegistryEntity[] }>(`/registry/${next}`)).entities;
    setEntities(only === undefined ? all : all.filter((entity) => entity.id === only));
    // Which agents use a skill is shown on the skill, so the agents are read along with the skills.
    if (next === "skills") {
      setAgents((await api<{ entities: RegistryAgent[] }>("/registry/agents")).entities);
    }
  };
  useEffect(() => {
    void load(collection).catch((reason: unknown) => setError(String(reason)));
  }, [collection]);
  async function run(operation: () => Promise<unknown>) {
    setBusy(true);
    setError("");
    try {
      await operation();
      await load();
      await onChanged?.();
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
  const needle = filter.trim().toLowerCase();
  const visible = entities.filter(
    (entity) => !needle || `${entity.name} ${entity.id}`.toLowerCase().includes(needle),
  );
  const drafts = visible.filter((entity) => entity.state === "draft");
  /** Activates the listed drafts one after the other; each is a deliberate click on the button above them. */
  const activateAll = (list: RegistryEntity[]) =>
    run(async () => {
      for (const entity of list)
        await api(
          `/registry/${collection}/${encodeURIComponent(entity.id)}/${entity.version}/state`,
          {
            method: "POST",
            body: JSON.stringify({ state: "active" }),
          },
        );
    });
  async function exportEntity(entity: RegistryEntity) {
    const response = await fetch(
      `/registry/${collection}/${encodeURIComponent(entity.id)}/export?version=${entity.version}`,
      { headers: authHeaders() },
    );
    setExported(response.ok ? await response.text() : `HTTP ${response.status}`);
  }
  return (
    <>
      {!embedded && (
        <PageHeader
          eyebrow="SET UP"
          title="Skills and tools"
          description="A skill is a written procedure agents can follow. Activating a skill does not give it to anyone: you choose, on each agent, which skills it gets (under Agents). Only a skill with a pattern is also offered to every agent when a request matches it. A tool is an Overlord tool or an MCP server an agent may use. Both have versions: an import is a draft, activate it to make it usable, retire a version you no longer want chosen. Works already running keep their version."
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
      {collection === "tools" && <BuiltinTools />}
      <Panel title={collection}>
        {!entities.length && (
          <Empty
            title="Nothing here"
            description="Paste a YAML document below and import it. An example is already filled in."
          />
        )}
        <div className="registry-tools">
          <input
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            placeholder={`Filter ${collection}`}
            aria-label={`Filter ${collection}`}
          />
          {drafts.length > 1 && (
            <button
              className="button button-small"
              disabled={busy}
              onClick={() => void activateAll(drafts)}
            >
              Activate {drafts.length} drafts
            </button>
          )}
        </div>
        {visible.map((entity) => {
          const meta = [
            entity.kind === "agent" &&
              `${entity.role} · ${entity.runtime}${entity.model ? ` · ${entity.model}` : ""}`,
            entity.kind === "agent" &&
              `skills: ${entity.skills.length ? entity.skills.map((ref) => ref.id).join(", ") : "none"}`,
            entity.kind === "skill" && entity.state === "active" && usedBy(entity, agents),
            entity.kind === "skill" &&
              entity.source &&
              `from ${entity.source.repo}@${entity.source.commit.slice(0, 8)}${entity.files?.length ? ` · ${entity.files.length} reference files` : ""}`,
          ]
            .filter(Boolean)
            .join(" · ");
          return (
            <div className="registry-row" key={`${entity.id}@${entity.version}`}>
              <div className="registry-main">
                <strong>{entity.name}</strong>
                {entity.id !== entity.name && <code>{entity.id}</code>}
                <span className="registry-meta">v{entity.version}</span>
                <Badge value={entity.state} />
              </div>
              <div className="registry-actions">
                {entity.state === "draft" && (
                  <button
                    className="button button-small"
                    disabled={busy}
                    onClick={() => void setState(entity, "active")}
                  >
                    Activate
                  </button>
                )}
                {entity.state === "active" && (
                  <button
                    className="button button-small"
                    disabled={busy}
                    onClick={() => void setState(entity, "retired")}
                  >
                    Retire
                  </button>
                )}
                <button
                  className="button button-small"
                  disabled={busy}
                  onClick={() => void exportEntity(entity)}
                >
                  YAML
                </button>
              </div>
              {meta && <small className="registry-meta registry-line">{meta}</small>}
            </div>
          );
        })}
        {exported && <pre>{exported}</pre>}
      </Panel>
      {collection === "skills" && (
        <SkillImportPanel
          installed={entities.filter((entity): entity is RegistrySkill => entity.kind === "skill")}
          onInstalled={() => load()}
        />
      )}
      <Panel
        title={`Add ${collection === "agents" ? "agents from YAML" : collection === "skills" ? "a skill" : "a tool"}`}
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
