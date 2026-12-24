import { useEffect, useState } from "react";
import { api, type AgentDefinition } from "../api";
import { Badge, Notice, PageHeader, Panel } from "../components";
import { RegistryPage } from "./Registry";

type Model = { id: string; efforts: string[]; isDefault: boolean };
const claudeModels = ["sonnet", "opus", "haiku"];

export function AgentsPage() {
  const [agents, setAgents] = useState<AgentDefinition[]>([]);
  const [models, setModels] = useState<Model[]>([]);
  const [selected, setSelected] = useState<string | null>("default");
  const [name, setName] = useState("");
  const [instructions, setInstructions] = useState("");
  const [model, setModel] = useState("");
  const [effort, setEffort] = useState("");
  const [provider, setProvider] = useState<"codex" | "claude">("codex");
  const [enabled, setEnabled] = useState(true);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function refresh() {
    try {
      const [nextAgents, nextModels] = await Promise.all([
        api<AgentDefinition[]>("/agents"),
        api<{ models: Model[] }>("/agent/models").catch(() => ({ models: [] })),
      ]);
      setAgents(nextAgents);
      setModels(nextModels.models);
      setSelected((current) =>
        current === null || nextAgents.some((agent) => agent.id === current) ? current : "default",
      );
    } catch (reason) {
      setError(String(reason));
    }
  }

  useEffect(() => {
    void refresh();
  }, []);

  useEffect(() => {
    const agent = agents.find((entry) => entry.id === selected);
    setName(agent?.name ?? "");
    setInstructions(agent?.instructions ?? "");
    setModel(agent?.agentSelection?.model ?? "");
    setEffort(agent?.agentSelection?.effort ?? "");
    setProvider(agent?.agentSelection?.provider === "claude" ? "claude" : "codex");
    setEnabled(agent?.enabled ?? true);
  }, [selected, agents]);

  async function saveAgent(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const saved = await api<AgentDefinition>(selected ? `/agents/${selected}` : "/agents", {
        method: selected ? "PUT" : "POST",
        body: JSON.stringify({
          name,
          instructions,
          enabled,
          agentSelection:
            provider === "claude"
              ? { provider: "claude", ...(model ? { model } : {}) }
              : model || effort
                ? { provider: "codex", ...(model ? { model } : {}), ...(effort ? { effort } : {}) }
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
  const efforts = model
    ? (models.find((entry) => entry.id === model)?.efforts ?? [])
    : [...new Set(models.flatMap((entry) => entry.efforts))];

  return (
    <>
      <PageHeader
        eyebrow="AGENTS"
        title="Agents"
        description="The agent that runs a Work is the coordinator: it reads the request, writes the requirements and the plan and does the work. Create it here (engine Codex or Claude Code, plus instructions). A Profile then picks it. Further down you can add specialist agents (for example a reviewer) that the coordinator may give single Tasks to."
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
                  {entry.orchestrationProfileCount === 1 ? "profile" : "profiles"}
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
                    setProvider(event.target.value as "codex" | "claude");
                    setModel("");
                    setEffort("");
                  }}
                >
                  <option value="codex">Codex</option>
                  <option value="claude">Claude Code</option>
                </select>
              </label>
              <label>
                {provider === "claude" ? "Claude model" : "Codex model"}
                <select
                  value={model}
                  onChange={(event) => {
                    setModel(event.target.value);
                    setEffort("");
                  }}
                >
                  <option value="">Default</option>
                  {model &&
                    !(
                      provider === "claude" ? claudeModels : models.map((entry) => entry.id)
                    ).includes(model) && <option value={model}>{model} · configured</option>}
                  {provider === "claude"
                    ? claudeModels.map((id) => (
                        <option key={id} value={id}>
                          {id}
                        </option>
                      ))
                    : models.map((item) => (
                        <option key={item.id} value={item.id}>
                          {item.id}
                          {item.isDefault ? " · default" : ""}
                        </option>
                      ))}
                </select>
              </label>
              {provider === "codex" && (
                <label>
                  Effort
                  <select value={effort} onChange={(event) => setEffort(event.target.value)}>
                    <option value="">Default</option>
                    {effort && !efforts.includes(effort) && (
                      <option value={effort}>{effort} · configured</option>
                    )}
                    {efforts.map((item) => (
                      <option key={item} value={item}>
                        {item}
                      </option>
                    ))}
                  </select>
                </label>
              )}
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
              Intake rules decide when a ticket starts a Work and with which Profile (the Profile
              names this agent as coordinator). For webhooks and schedules, use Automations.
            </p>
            <a
              className="button"
              href={`/app/orchestration?agent=${encodeURIComponent(selected ?? "")}`}
            >
              Open the intake rules
            </a>
          </Panel>
        </div>
      </div>
      <h2>Specialist agents for Tasks (optional)</h2>
      <p className="helper">
        Without specialists every Task runs with the coordinator. A specialist has a role and a
        version; a Profile says which ones a Work may use.
      </p>
      <RegistryPage collections={["agents"]} embedded />
    </>
  );
}
