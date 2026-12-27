import { useEffect, useState } from "react";
import { api, type AgentDefinition } from "../api";
import { Badge, Notice, PageHeader, Panel } from "../components";
import { engineNames, useRuntimes, type Runtime, type RuntimeModel } from "../runtimes";
import { RegistryPage } from "./Registry";

type Setting = Runtime["settings"][number];

export function AgentsPage() {
  const [agents, setAgents] = useState<AgentDefinition[]>([]);
  const runtimes = useRuntimes();
  const [models, setModels] = useState<RuntimeModel[]>([]);
  const [selected, setSelected] = useState<string | null>("default");
  const [name, setName] = useState("");
  const [instructions, setInstructions] = useState("");
  const [settings, setSettings] = useState<Record<string, string>>({});
  // Empty means the default engine, the first registered one.
  const [chosen, setProvider] = useState("");
  const runtime = runtimes.find((entry) => entry.id === chosen) ?? runtimes[0];
  const provider = runtime?.id ?? "";
  const [enabled, setEnabled] = useState(true);
  const [skills, setSkills] = useState<string[]>([]);
  const [available, setAvailable] = useState<{ id: string; name: string }[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function refresh() {
    try {
      const nextAgents = await api<AgentDefinition[]>("/agents");
      setAgents(nextAgents);
      setSelected((current) =>
        current === null || nextAgents.some((agent) => agent.id === current) ? current : "default",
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
      .catch(() => setAvailable([]));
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
    setInstructions(agent?.instructions ?? "");
    const { provider: engine = "", ...stored } = agent?.agentSelection ?? {};
    setProvider(engine);
    setSettings(
      Object.fromEntries(
        Object.entries(stored).filter((entry): entry is [string, string] => !!entry[1]),
      ),
    );
    setEnabled(agent?.enabled ?? true);
    setSkills(agent?.skills ?? []);
  }, [selected, agents]);

  async function saveAgent(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    const selection = Object.fromEntries(Object.entries(settings).filter(([, value]) => value));
    try {
      const saved = await api<AgentDefinition>(selected ? `/agents/${selected}` : "/agents", {
        method: selected ? "PUT" : "POST",
        body: JSON.stringify({
          name,
          instructions,
          enabled,
          skills,
          // The default engine with no settings is stored as "no selection".
          agentSelection:
            provider && (provider !== runtimes[0]?.id || Object.keys(selection).length)
              ? { provider, ...selection }
              : null,
        }),
      });
      await refresh();
      setSelected(saved.id);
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
      await api(`/agents/${selected}`, { method: "DELETE" });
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
        description={`The agent that runs a Work is the coordinator: it reads the request, writes the requirements and the plan and does the work. Create it here (engine ${engineNames(runtimes)}, plus instructions). A Team then picks it. Further down you can add specialist agents (for example a reviewer) that the coordinator may give single Tasks to.`}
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
                  <Badge value={entry.enabled ? "enabled" : "disabled"} />
                </span>
                <small>
                  {entry.id === "default" ? "Default" : "Custom"} ·{" "}
                  {entry.orchestrationProfileCount ?? 0}{" "}
                  {entry.orchestrationProfileCount === 1 ? "team" : "teams"}
                </small>
              </button>
            ))}
          </div>
        </Panel>
        <div className="stack">
          <Panel title={agent ? `Configure ${agent.name}` : "New agent"}>
            <p className="section-intro">
              The agent is shared by manual starts and Linear. Changes apply to new Works; existing
              Works keep its initial settings.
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
                {available.length ? (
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
      <h2>Specialist agents for Tasks (optional)</h2>
      <p className="helper">
        Without specialists every Task runs with the coordinator. A specialist has a role and a
        version; a Team says which ones a Work may use.
      </p>
      <RegistryPage collections={["agents"]} embedded />
    </>
  );
}
