import { useEffect, useState } from "react";
import type { AgentDefinition, IntakeRule, Profile } from "@overlord/core/domain";
import { api } from "../api";
import { Notice, Panel } from "../components";
import { DEFAULT_MODES, TEAM_STEPS, teamSummary, type TeamMode } from "../team";

const MODES = ["auto", "approve", "off"] as const;
type Mode = TeamMode;
const MODE_LABEL: Record<Mode, string> = { auto: "Automatic", approve: "You approve", off: "Skip" };

const blankProfile = (): Profile => ({
  id: "",
  version: 0,
  name: "",
  autonomy: {},
  allowedAgents: [],
  coordinator: "",
  defaultEnvironment: "",
});
const blankRule = (): IntakeRule => ({
  id: "",
  version: 0,
  enabled: true,
  integrationId: "linear",
  match: {},
  priority: 0,
  profileId: "",
});
const number = (value: string) => (value.trim() === "" ? undefined : Number(value));

/** Edits Teams and Intake rules through the admin API; every save creates the next version (ADR 0017). */
export function ProfileEditor({
  profiles,
  rules,
  agents,
  environments,
  onSaved,
  section,
}: {
  profiles: readonly Profile[];
  rules: readonly IntakeRule[];
  agents: readonly AgentDefinition[];
  environments: readonly string[];
  onSaved: () => Promise<void>;
  section: "profiles" | "rules";
}) {
  const [profile, setProfile] = useState<Profile>(blankProfile());
  const [rule, setRule] = useState<IntakeRule>(blankRule());
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [specialists, setSpecialists] = useState<{ id: string; name: string; role: string }[]>([]);
  useEffect(() => {
    void api<{ entities: { id: string; name: string; role: string; state: string }[] }>(
      "/registry/agents",
    )
      .then(({ entities }) => {
        const seen = new Map<string, { id: string; name: string; role: string }>();
        for (const entity of entities) if (entity.state === "active") seen.set(entity.id, entity);
        setSpecialists([...seen.values()]);
      })
      .catch(() => setSpecialists([]));
  }, []);
  async function save(url: string, body: unknown) {
    setBusy(true);
    setError("");
    try {
      await api(url, { method: "PUT", body: JSON.stringify(body) });
      await onSaved();
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusy(false);
    }
  }
  const budget = profile.budget ?? {};
  const setBudget = (change: Record<string, number | undefined>) => {
    const next = Object.fromEntries(
      Object.entries({ ...budget, ...change }).filter(([, value]) => value !== undefined),
    );
    setProfile({ ...profile, budget: Object.keys(next).length ? next : undefined });
  };
  const toggleAgent = (id: string) =>
    setProfile({
      ...profile,
      allowedAgents: profile.allowedAgents.includes(id)
        ? profile.allowedAgents.filter((entry) => entry !== id)
        : [...profile.allowedAgents, id],
    });
  const setMode = (step: string, mode: Mode | "") => {
    const next = { ...profile.autonomy } as Record<string, Mode>;
    if (mode) next[step] = mode;
    else delete next[step];
    setProfile({ ...profile, autonomy: next });
  };
  const summary = teamSummary({
    coordinator: agents.find((agent) => agent.id === profile.coordinator)?.name,
    specialists: specialists
      .filter((agent) => profile.allowedAgents.includes(agent.id))
      .map((agent) => agent.name),
    environment: profile.defaultEnvironment || undefined,
    autonomy: profile.autonomy,
    maxParallelTasks: profile.maxParallelTasks,
    budget,
  });
  return (
    <>
      {error && <Notice tone="error">{error}</Notice>}
      {section === "profiles" && (
        <Panel title="Create or edit a Team">
          <p>
            A Team says how a Work is run: which agent coordinates, where it runs, how much it may
            do alone and how much it may spend. A save creates the next version; Works already
            running follow the latest one.
          </p>
          <div className="team-summary">
            <small>In plain words</small>
            <p>{summary}</p>
          </div>
          <div className="actions-row">
            {profiles.map((entry) => (
              <button className="button" key={entry.id} onClick={() => setProfile(entry)}>
                {entry.id} · v{entry.version}
              </button>
            ))}
            <button className="button" onClick={() => setProfile(blankProfile())}>
              New Team
            </button>
          </div>
          <form
            className="form-grid"
            onSubmit={(event) => {
              event.preventDefault();
              // The server assigns the version, so a new Team must not send version 0.
              const body: Partial<Profile> = { ...profile };
              delete body.version;
              void save(`/profiles/${encodeURIComponent(profile.id)}`, body);
            }}
          >
            <label>
              Identifier
              <input
                required
                disabled={profile.version > 0}
                value={profile.id}
                onChange={(event) => setProfile({ ...profile, id: event.target.value })}
              />
            </label>
            <label>
              Name
              <input
                required
                value={profile.name}
                onChange={(event) => setProfile({ ...profile, name: event.target.value })}
              />
            </label>
            <label>
              Coordinator
              <select
                required
                value={profile.coordinator}
                onChange={(event) => setProfile({ ...profile, coordinator: event.target.value })}
              >
                <option value="">Choose an agent</option>
                {agents.map((agent) => (
                  <option key={agent.id} value={agent.id}>
                    {agent.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Environment
              <select
                required
                value={profile.defaultEnvironment}
                onChange={(event) =>
                  setProfile({ ...profile, defaultEnvironment: event.target.value })
                }
              >
                <option value="">Choose an environment</option>
                {environments.map((id) => (
                  <option key={id} value={id}>
                    {id}
                  </option>
                ))}
              </select>
            </label>
            <fieldset>
              <legend>Specialists a Task may use (none: every Task uses the coordinator)</legend>
              {!specialists.length && (
                <small className="helper">
                  No active specialist agents. Add some at the bottom of the Agents page.
                </small>
              )}
              {specialists.map((agent) => (
                <label key={agent.id}>
                  <input
                    type="checkbox"
                    checked={profile.allowedAgents.includes(agent.id)}
                    onChange={() => toggleAgent(agent.id)}
                  />{" "}
                  {agent.name} · {agent.role}
                </label>
              ))}
            </fieldset>
            <fieldset className="team-steps">
              <legend>What waits for you</legend>
              {TEAM_STEPS.map(([step, name, help]) => {
                const chosen = (profile.autonomy as Record<string, Mode>)[step];
                const effective = chosen ?? DEFAULT_MODES[step];
                return (
                  <div key={step} className={`team-step ${effective === "approve" ? "needs" : ""}`}>
                    <div>
                      <strong>{name}</strong>
                      <small>{help}</small>
                    </div>
                    <div className="segmented" role="group" aria-label={`${name}: who decides`}>
                      {MODES.filter((mode) => !(step === "merge" && mode === "auto")).map(
                        (mode) => (
                          <button
                            type="button"
                            key={mode}
                            className="segment"
                            aria-pressed={effective === mode}
                            onClick={() => setMode(step, mode === DEFAULT_MODES[step] ? "" : mode)}
                          >
                            {MODE_LABEL[mode]}
                          </button>
                        ),
                      )}
                    </div>
                  </div>
                );
              })}
            </fieldset>
            <label>
              Who may approve from Linear (user ids, separated by commas)
              <input
                value={(profile.approvers ?? []).join(", ")}
                onChange={(event) => {
                  const approvers = event.target.value
                    .split(",")
                    .map((entry) => entry.trim())
                    .filter(Boolean);
                  setProfile({ ...profile, approvers: approvers.length ? approvers : undefined });
                }}
              />
            </label>
            <fieldset>
              <legend>Limits (empty: none, or the default)</legend>
              <label>
                Tasks at the same time
                <input
                  type="number"
                  min={1}
                  value={profile.maxParallelTasks ?? ""}
                  onChange={(event) =>
                    setProfile({ ...profile, maxParallelTasks: number(event.target.value) })
                  }
                />
              </label>
              <label>
                Correction Tasks per Work
                <input
                  type="number"
                  min={0}
                  value={profile.maxFeedbackCorrections ?? ""}
                  onChange={(event) =>
                    setProfile({ ...profile, maxFeedbackCorrections: number(event.target.value) })
                  }
                />
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={profile.requireVerification ?? false}
                  onChange={(event) =>
                    setProfile({ ...profile, requireVerification: event.target.checked })
                  }
                />{" "}
                Require a passed verification before a pull request
              </label>
              <label>
                Budget: executions
                <input
                  type="number"
                  min={1}
                  value={budget.maxExecutions ?? ""}
                  onChange={(event) => setBudget({ maxExecutions: number(event.target.value) })}
                />
              </label>
              <label>
                Budget: tokens
                <input
                  type="number"
                  min={1}
                  value={budget.maxTokens ?? ""}
                  onChange={(event) => setBudget({ maxTokens: number(event.target.value) })}
                />
              </label>
              <label>
                Budget: USD
                <input
                  type="number"
                  min={0}
                  step="any"
                  value={budget.maxCostUsd ?? ""}
                  onChange={(event) => setBudget({ maxCostUsd: number(event.target.value) })}
                />
              </label>
              <label>
                Budget: minutes
                <input
                  type="number"
                  min={1}
                  value={budget.maxMinutes ?? ""}
                  onChange={(event) => setBudget({ maxMinutes: number(event.target.value) })}
                />
              </label>
            </fieldset>
            <button className="button" disabled={busy}>
              Save Team
            </button>
          </form>
        </Panel>
      )}
      {section === "rules" && (
        <Panel title="Create or edit an intake rule">
          <p>
            A rule decides which events start a Work and which Team runs it. With equal scope the
            higher priority wins; equal priority is ambiguous and the request waits.
          </p>
          <div className="actions-row">
            {rules.map((entry) => (
              <button className="button" key={entry.id} onClick={() => setRule(entry)}>
                {entry.id} · v{entry.version}
              </button>
            ))}
            <button className="button" onClick={() => setRule(blankRule())}>
              New rule
            </button>
          </div>
          <form
            className="form-grid"
            onSubmit={(event) => {
              event.preventDefault();
              // The server assigns the version.
              const body: Partial<IntakeRule> = { ...rule };
              delete body.version;
              void save(`/intake-rules/${encodeURIComponent(rule.id)}`, body);
            }}
          >
            <label>
              Identifier
              <input
                required
                disabled={rule.version > 0}
                value={rule.id}
                onChange={(event) => setRule({ ...rule, id: event.target.value })}
              />
            </label>
            <label>
              Integration
              <input
                required
                value={rule.integrationId}
                onChange={(event) => setRule({ ...rule, integrationId: event.target.value })}
              />
            </label>
            <label>
              Linear project (empty: any)
              <input
                value={rule.match.project ?? ""}
                onChange={(event) =>
                  setRule({
                    ...rule,
                    match: { ...rule.match, project: event.target.value || undefined },
                  })
                }
              />
            </label>
            <label>
              Linear team (empty: any)
              <input
                value={rule.match.team ?? ""}
                onChange={(event) =>
                  setRule({
                    ...rule,
                    match: { ...rule.match, team: event.target.value || undefined },
                  })
                }
              />
            </label>
            <label>
              Priority
              <input
                type="number"
                required
                value={rule.priority}
                onChange={(event) => setRule({ ...rule, priority: Number(event.target.value) })}
              />
            </label>
            <label>
              Team
              <select
                required
                value={rule.profileId}
                onChange={(event) => setRule({ ...rule, profileId: event.target.value })}
              >
                <option value="">Choose a Team</option>
                {profiles.map((entry) => (
                  <option key={entry.id} value={entry.id}>
                    {entry.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <input
                type="checkbox"
                checked={rule.enabled}
                onChange={(event) => setRule({ ...rule, enabled: event.target.checked })}
              />{" "}
              Enabled
            </label>
            <button className="button" disabled={busy}>
              Save rule
            </button>
          </form>
        </Panel>
      )}
    </>
  );
}
