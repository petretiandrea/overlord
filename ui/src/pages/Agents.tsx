import { useEffect, useState } from "react";
import type { RegistryAgent } from "@overlord/core/domain";
import { api } from "../api";
import { Badge, Notice, PageHeader, Panel } from "../components";
import { engineNames, useRuntimes, type Runtime, type RuntimeModel } from "../runtimes";
import { RegistryPage } from "./Registry";

type Setting = Runtime["settings"][number];

type Usage = Record<string, { profiles: number; works: number }>;

/** One row per agent: the version in use (the newest active one), or else the newest, and its status. */
function catalogOf(versions: readonly RegistryAgent[]) {
  return [...new Set(versions.map((entry) => entry.id))].map((id) => {
    const own = versions.filter((entry) => entry.id === id);
    const active = own.filter((entry) => entry.state === "active").at(-1);
    const current = active ?? own[own.length - 1];
    const status = active ? "enabled" : current.state === "draft" ? "draft" : "disabled";
    return { ...current, status };
  });
}

export function AgentsPage() {
  const [agents, setAgents] = useState<ReturnType<typeof catalogOf>>([]);
  const [usage, setUsage] = useState<Usage>({});
  const runtimes = useRuntimes();
  const [models, setModels] = useState<RuntimeModel[]>([]);
  const [selected, setSelected] = useState<string | null>("default");
  const [name, setName] = useState("");
  const [role, setRole] = useState("general");
  const [instructions, setInstructions] = useState("");
  const [settings, setSettings] = useState<Record<string, string>>({});
  // Empty means the default engine, the first registered one.
  const [chosen, setProvider] = useState("");
  const runtime = runtimes.find((entry) => entry.id === chosen) ?? runtimes[0];
  const provider = runtime?.id ?? "";
  const [enabled, setEnabled] = useState(true);
  const [skills, setSkills] = useState<string[]>([]);
  // Null until the list is read: an unread list must not remove anything from the agent.
  const [available, setAvailable] = useState<{ id: string; name: string }[] | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  // Remounts the version list after the form changes the catalog.
  const [revision, setRevision] = useState(0);

  async function refresh() {
    try {
      const data = await api<{ entities: RegistryAgent[]; usage: Usage }>("/registry/agents");
      const next = catalogOf(data.entities);
      setAgents(next);
      setUsage(data.usage);
      setSelected((current) =>
        current === null || next.some((agent) => agent.id === current) ? current : "default",
      );
    } catch (reason) {
      setError(String(reason));
    }
  }

  useEffect(() => {
    void refresh();
    // The skills an agent can be given are the active ones; the newest version of each is what runs.
    void api<{ entities: { id: string; name: string; version: number }[] }>(
      "/registry/skills?state=active",
    )
      .then((data) => {
        const newest = new Map<string, { id: string; name: string; version: number }>();
        for (const skill of data.entities)
          if ((newest.get(skill.id)?.version ?? 0) < skill.version) newest.set(skill.id, skill);
        setAvailable([...newest.values()]);
      })
      .catch((reason) => setError(String(reason)));
  }, []);

  useEffect(() => {
    setModels([]);
    if (!provider) return;
    let current = true;
    void api<{ models: RuntimeModel[] }>(`/runtimes/${provider}/models`)
      .then((data) => current && setModels(data.models))
      .catch(() => {});
    return () => {
      current = false;
    };
  }, [provider]);

  useEffect(() => {
    const agent = agents.find((entry) => entry.id === selected);
    setName(agent?.name ?? "");
    setRole(agent?.role ?? "general");
    setInstructions(agent?.instructions ?? "");
    setProvider(agent?.runtime ?? "");
    setSettings({
      ...agent?.settings,
      ...(agent?.model && { model: agent.model }),
      ...(agent?.effort && { effort: agent.effort }),
    });
    setEnabled(agent ? agent.status !== "disabled" : true);
    setSkills(agent?.skills.map((ref) => ref.id) ?? []);
  }, [selected, agents]);

  async function saveAgent(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    const current = agents.find((entry) => entry.id === selected);
    const refs = new Map(current?.skills.map((ref) => [ref.id, ref]));
    // A skill that is no longer active cannot be assigned again; a pinned version stays as it is.
    const assigned = skills
      .filter(
        (id) =>
          !available ||
          available.some((skill) => skill.id === id) ||
          (refs.get(id)?.version ?? "latest") !== "latest",
      )
      .map((id) => refs.get(id) ?? { id });
    const { model, effort, ...others } = Object.fromEntries(
      Object.entries(settings).filter(([, value]) => value),
    );
    try {
      const saved = await api<RegistryAgent>(
        selected ? `/registry/agents/${encodeURIComponent(selected)}` : "/registry/agents",
        {
          method: selected ? "PUT" : "POST",
          body: JSON.stringify({
            name,
            role,
            instructions,
            enabled,
            runtime: provider,
            ...(model && { model }),
            ...(effort && { effort }),
            settings: others,
            skills: assigned,
            capabilities: current?.capabilities ?? ["terminal", "filesystem", "git"],
            tools: current?.tools ?? [],
            ...(current?.connection && { connection: current.connection }),
          }),
        },
      );
      await refresh();
      setSelected(saved.id);
      setRevision((value) => value + 1);
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusy(false);
    }
  }

  async function deleteAgent() {
    if (!selected || selected === "default") return;
    setBusy(true);
    setError("");
    try {
      await api(`/registry/agents/${encodeURIComponent(selected)}`, { method: "DELETE" });
      setSelected("default");
      await refresh();
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusy(false);
    }
  }

  const agent = agents.find((entry) => entry.id === selected);
  /** The values to choose from for a setting of the selected engine. */
  function choices(setting: Setting): string[] {
    if (setting.key === "model")
      return models.length ? models.map((entry) => entry.id) : [...(setting.suggestions ?? [])];
    if (setting.key === "effort") {
      const selected = models.filter((entry) => !settings.model || entry.id === settings.model);
      // The CLI may list efforts the engine does not accept.
      const efforts = [...new Set(selected.flatMap((entry) => entry.efforts ?? []))].filter(
        (effort) => !setting.options || setting.options.includes(effort),
      );
      if (efforts.length) return efforts;
    }
    return [...(setting.options ?? setting.suggestions ?? [])];
  }

  return (
    <>
      <PageHeader
        eyebrow="SET UP"
        title="Agents"
        description={`Every agent is here. A Team picks one as its coordinator, which reads the request, writes the requirements and the plan and does the work, and may allow others (for example a reviewer) for single Tasks. An agent is an engine (${engineNames(runtimes)}) plus instructions and skills.`}
      />
      {error && <Notice tone="error">{error}</Notice>}
      <div className="activity-grid">
        <Panel
          title="Available agents"
          action={
            <button
              className="button button-secondary"
              onClick={() => {
                setSelected(null);
              }}
            >
              New agent
            </button>
          }
        >
          <div className="task-list">
            {agents.map((entry) => (
              <button
                key={entry.id}
                className={`task-row ${selected === entry.id ? "selected" : ""}`}
                onClick={() => {
                  setSelected(entry.id);
                }}
                aria-pressed={selected === entry.id}
              >
                <span className="task-row-top">
                  <strong>{entry.name}</strong>
                  <Badge value={entry.status} />
                </span>
                <small>
                  {entry.role} · {usage[entry.id]?.profiles ?? 0}{" "}
                  {usage[entry.id]?.profiles === 1 ? "team" : "teams"}
                </small>
              </button>
            ))}
          </div>
        </Panel>
        <div className="stack">
          <Panel title={agent ? `Configure ${agent.name}` : "New agent"}>
            <p className="section-intro">
              Saving creates a new version. Works and Tasks already pinned to a version keep it; new
              ones use this one.
            </p>
            <form className="stack compact" onSubmit={saveAgent}>
              <label>
                Name
                <input
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  required
                  maxLength={100}
                />
              </label>
              <label>
                Role
                <input
                  value={role}
                  onChange={(event) => setRole(event.target.value)}
                  required
                  maxLength={64}
                  placeholder="general, reviewer, implementer…"
                />
              </label>
              <label>
                Instructions
                <textarea
                  value={instructions}
                  onChange={(event) => setInstructions(event.target.value)}
                  rows={5}
                  maxLength={20000}
                  placeholder="Role and way of working"
                />
              </label>
              <label>
                Engine
                <select
                  value={provider}
                  onChange={(event) => {
                    setProvider(event.target.value);
                    setSettings({});
                  }}
                >
                  {runtimes.map((entry) => (
                    <option key={entry.id} value={entry.id}>
                      {entry.name}
                    </option>
                  ))}
                </select>
              </label>
              {runtime?.settings.map((setting) => {
                const value = settings[setting.key] ?? "";
                const values = choices(setting);
                // Changing the model clears the other settings: they depend on it.
                const change = (next: string) =>
                  setSettings((current) =>
                    setting.key === "model" ? { model: next } : { ...current, [setting.key]: next },
                  );
                return (
                  <label key={`${runtime.id}-${setting.key}`}>
                    {setting.key === "model" ? `${runtime.name} model` : setting.label}
                    {setting.key === "model" || values.length ? (
                      <select value={value} onChange={(event) => change(event.target.value)}>
                        <option value="">Default</option>
                        {value && !values.includes(value) && (
                          <option value={value}>{value} · configured</option>
                        )}
                        {values.map((item) => (
                          <option key={item} value={item}>
                            {item}
                            {setting.key === "model" &&
                            models.find((entry) => entry.id === item)?.isDefault
                              ? " · default"
                              : ""}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <input value={value} onChange={(event) => change(event.target.value)} />
                    )}
                  </label>
                );
              })}
              <fieldset>
                <legend>Skills</legend>
                <small className="helper">
                  The skills this agent follows when it works, each with its reference files. Only
                  active skills are listed; the newest active version is used. Import and activate
                  them in the Skills tab.
                </small>
                {available?.length ? (
                  <div className="skill-choice">
                    {available.map((skill) => (
                      <label key={skill.id}>
                        <input
                          type="checkbox"
                          checked={skills.includes(skill.id)}
                          onChange={(event) =>
                            setSkills((current) =>
                              event.target.checked
                                ? [...current, skill.id]
                                : current.filter((id) => id !== skill.id),
                            )
                          }
                        />
                        {skill.name}
                      </label>
                    ))}
                  </div>
                ) : (
                  <small className="helper">No active skills yet.</small>
                )}
              </fieldset>
              {selected !== "default" && (
                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={enabled}
                    onChange={(event) => setEnabled(event.target.checked)}
                  />{" "}
                  Agent enabled
                </label>
              )}
              <div className="actions-row">
                <button className="button button-primary" disabled={busy || !name.trim()}>
                  Save agent
                </button>
                {agent && agent.id !== "default" && (
                  <button
                    type="button"
                    className="button button-danger"
                    disabled={busy}
                    onClick={() => void deleteAgent()}
                  >
                    Delete
                  </button>
                )}
              </div>
            </form>
          </Panel>
          <Panel title="Auto-start">
            <p>
              Intake rules decide when a ticket starts a Work and with which Team (the Team names
              this agent as coordinator). For webhooks and schedules, use Automations.
            </p>
            <a className="button" href="/app/settings?tab=triggers">
              Open the intake rules
            </a>
          </Panel>
        </div>
      </div>
      <h2>Versions and files</h2>
      <p className="helper">
        The versions of the selected agent: activate an imported draft, retire a version you no
        longer want chosen, or take it as YAML.
      </p>
      <RegistryPage
        key={`${selected}-${revision}`}
        collections={["agents"]}
        only={selected ?? ""}
        onChanged={refresh}
        embedded
      />
    </>
  );
}
