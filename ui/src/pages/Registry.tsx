import { useEffect, useState } from "react";
import type { RegistryAgent, RegistryEntity, RegistrySkill } from "@overlord/core/domain";
import { api } from "../api";
import { Badge, Empty, Notice, PageHeader, Panel } from "../components";
import { SkillImportPanel } from "./SkillImport";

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

/** Who gets a skill: the agents that list it (the newest version of each agent), or everyone through its pattern. */
function usedBy(
  skill: RegistrySkill,
  agents: readonly RegistryAgent[],
  coordinators: readonly { name: string; skills?: string[] }[],
): string {
  const newest = new Map<string, RegistryAgent>();
  for (const agent of agents)
    if (agent.state !== "retired" && (newest.get(agent.id)?.version ?? 0) < agent.version)
      newest.set(agent.id, agent);
  const names = [
    ...coordinators.filter((agent) => agent.skills?.includes(skill.id)).map((agent) => agent.name),
    ...[...newest.values()]
      .filter((agent) => agent.skills.some((ref) => ref.id === skill.id))
      .map((agent) => agent.name),
  ];
  const everyone = skill.match ? "offered to every agent when a request matches" : "";
  const own = names.length ? `used by ${names.join(", ")}` : "not given to any agent yet";
  return everyone && names.length ? `${own}; ${everyone}` : everyone || own;
}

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
  const [assigning, setAssigning] = useState("");
  const [choices, setChoices] = useState<RegistrySkill[]>([]);
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [saved, setSaved] = useState("");
  const [filter, setFilter] = useState("");
  const [agents, setAgents] = useState<RegistryAgent[]>([]);
  const [coordinators, setCoordinators] = useState<{ name: string; skills?: string[] }[]>([]);
  const load = async (next: Collection = collection) => {
    setEntities((await api<{ entities: RegistryEntity[] }>(`/registry/${next}`)).entities);
    // Which agents use a skill is shown on the skill, so the agents are read along with the skills.
    if (next === "skills") {
      setAgents((await api<{ entities: RegistryAgent[] }>("/registry/agents")).entities);
      setCoordinators(await api<{ name: string; skills?: string[] }[]>("/agents"));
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
  /** The skills an agent can be given: the newest active version of each id. */
  async function openAssign(agent: RegistryAgent) {
    const all = (await api<{ entities: RegistrySkill[] }>("/registry/skills?state=active"))
      .entities;
    const newest = new Map<string, RegistrySkill>();
    for (const skill of all)
      if ((newest.get(skill.id)?.version ?? 0) < skill.version) newest.set(skill.id, skill);
    setChoices([...newest.values()]);
    setChosen(new Set(agent.skills.map((ref) => ref.id)));
    setAssigning(`${agent.id}@${agent.version}`);
    setSaved("");
  }
  /** Versions are immutable: changing an agent's skills saves a new draft version of it. */
  const saveAssign = (agent: RegistryAgent) =>
    run(async () => {
      const file: Record<string, unknown> = { ...agent };
      delete file.version;
      delete file.state;
      const kept = new Map(agent.skills.map((ref) => [ref.id, ref]));
      file.skills = [...chosen].map((id) => kept.get(id) ?? { id });
      // JSON is YAML, so the import endpoint takes it as it is.
      const done = await api<{ created: { id: string; version: number }[] }>("/registry/import", {
        method: "POST",
        body: JSON.stringify({ yaml: JSON.stringify(file) }),
      });
      setAssigning("");
      setSaved(
        `${agent.name} now has a draft version ${done.created[0]?.version} with these skills. Activate it to use it.`,
      );
    });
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
          description="A skill is a written procedure agents can follow. Activating a skill does not give it to anyone: you choose, on each agent, which skills it gets (Agents, then Choose skills). Only a skill with a pattern is also offered to every agent when a request matches it. A tool is an Overlord tool or an MCP server an agent may use. Both have versions: an import is a draft, activate it to make it usable, retire a version you no longer want chosen. Works already running keep their version."
        />
      )}
      {error && <Notice tone="error">{error}</Notice>}
      {saved && <Notice tone="success">{saved}</Notice>}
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
            entity.kind === "skill" &&
              entity.state === "active" &&
              usedBy(entity, agents, coordinators),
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
                {entity.kind === "agent" && (
                  <button
                    className="button button-small"
                    disabled={busy}
                    onClick={() => void run(() => openAssign(entity))}
                  >
                    Choose skills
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
              {entity.kind === "agent" && assigning === `${entity.id}@${entity.version}` && (
                <div className="registry-line">
                  {!choices.length && (
                    <small className="registry-meta">
                      No active skills yet. Import some below and activate them first.
                    </small>
                  )}
                  <div className="skill-choice">
                    {choices.map((skill) => (
                      <label key={skill.id}>
                        <input
                          type="checkbox"
                          checked={chosen.has(skill.id)}
                          onChange={(event) =>
                            setChosen((current) => {
                              const next = new Set(current);
                              if (event.target.checked) next.add(skill.id);
                              else next.delete(skill.id);
                              return next;
                            })
                          }
                        />
                        {skill.name}
                      </label>
                    ))}
                  </div>
                  <div className="registry-actions">
                    <button
                      className="button button-small"
                      disabled={busy}
                      onClick={() => void saveAssign(entity)}
                    >
                      Save as a new draft version
                    </button>
                    <button className="button button-small" onClick={() => setAssigning("")}>
                      Cancel
                    </button>
                  </div>
                </div>
              )}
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
