import { useEffect, useState } from "react";
import {
  DEFAULT_AUTONOMY,
  type AgentDefinition,
  type AutonomyMode,
  type Profile,
} from "@overlord/core/domain";
import { api } from "../api";
import { Empty, Notice, Panel, Timeline } from "../components";
import { TEAM_STEPS, teamStepReady, teamSummary } from "../team";

const MODES = ["auto", "approve", "off"] as const;
const MODE_LABEL: Record<AutonomyMode, string> = {
  auto: "Automatic",
  approve: "You approve",
  off: "Skip",
};
const STAGES = ["Who", "Where", "Your say", "Limits", "Review"] as const;

const blank = (): Profile => ({
  id: "",
  version: 0,
  name: "",
  autonomy: {},
  allowedAgents: [],
  coordinator: "",
  defaultEnvironment: "",
});
const number = (value: string) => (value.trim() === "" ? undefined : Number(value));
const slug = (value: string) =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

interface Specialist {
  id: string;
  name: string;
  role: string;
}

/** The list of Teams, and a step-by-step form to create or change one. */
export function TeamsPage({
  profiles,
  agents,
  environments,
  onSaved,
}: {
  profiles: readonly Profile[];
  agents: readonly AgentDefinition[];
  environments: readonly string[];
  onSaved: () => Promise<void>;
}) {
  const [draft, setDraft] = useState<Profile | null>(null);
  const [stage, setStage] = useState(0);
  const [idTouched, setIdTouched] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [specialists, setSpecialists] = useState<Specialist[]>([]);
  useEffect(() => {
    void api<{ entities: { id: string; name: string; role: string; state: string }[] }>(
      "/registry/agents",
    )
      .then(({ entities }) => {
        const seen = new Map<string, Specialist>();
        for (const entity of entities) if (entity.state === "active") seen.set(entity.id, entity);
        setSpecialists([...seen.values()]);
      })
      .catch(() => setSpecialists([]));
  }, []);
  const agentName = (id: string) => agents.find((agent) => agent.id === id)?.name ?? id;
  const open = (profile: Profile) => {
    setDraft(profile);
    setStage(0);
    setIdTouched(profile.version > 0);
    setError("");
  };
  const close = () => {
    setDraft(null);
    setError("");
  };
  async function save(profile: Profile) {
    setBusy(true);
    setError("");
    try {
      // The server assigns the version, so a new Team must not send version 0.
      const body: Partial<Profile> = { ...profile };
      delete body.version;
      await api(`/profiles/${encodeURIComponent(profile.id)}`, {
        method: "PUT",
        body: JSON.stringify(body),
      });
      await onSaved();
      close();
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusy(false);
    }
  }

  if (!draft) {
    return (
      <Panel
        title="Your Teams"
        action={
          <button className="button button-primary" onClick={() => open(blank())}>
            New Team
          </button>
        }
      >
        <p>
          A Team is a way of working: who leads, where the work runs, what waits for your approval
          and how much it may spend. Intake rules and the New Work form pick a Team.
        </p>
        {profiles.map((profile) => (
          <div className="team-row" key={profile.id}>
            <div>
              <strong>{profile.name}</strong>
              <small className="mono">
                {profile.id} · version {profile.version}
              </small>
              <p>
                {teamSummary({
                  coordinator: agentName(profile.coordinator),
                  specialists: specialists
                    .filter(
                      (agent) =>
                        agent.id !== profile.coordinator &&
                        profile.allowedAgents.includes(agent.id),
                    )
                    .map((agent) => agent.name),
                  environment: profile.defaultEnvironment || undefined,
                  autonomy: profile.autonomy,
                  maxParallelTasks: profile.maxParallelTasks,
                  budget: profile.budget ?? {},
                })}
              </p>
              {agents.find((agent) => agent.id === profile.coordinator)?.enabled === false && (
                <small className="helper">
                  Coordinator disabled: this Team does not start new Works until you re-enable it
                  under Agents.
                </small>
              )}
            </div>
            <button className="button" onClick={() => open(profile)}>
              Edit
            </button>
          </div>
        ))}
        {!profiles.length && (
          <Empty
            title="No Teams yet"
            description="Create the first one: it takes five short steps."
          />
        )}
      </Panel>
    );
  }

  const set = (change: Partial<Profile>) => setDraft({ ...draft, ...change });
  const budget = draft.budget ?? {};
  const setBudget = (change: Record<string, number | undefined>) => {
    const next = Object.fromEntries(
      Object.entries({ ...budget, ...change }).filter(([, value]) => value !== undefined),
    );
    set({ budget: Object.keys(next).length ? next : undefined });
  };
  const setMode = (step: string, mode: AutonomyMode | "") => {
    const next = { ...draft.autonomy } as Record<string, AutonomyMode>;
    if (mode) next[step] = mode;
    else delete next[step];
    set({ autonomy: next });
  };
  const toggleAgent = (id: string) =>
    set({
      allowedAgents: draft.allowedAgents.includes(id)
        ? draft.allowedAgents.filter((entry) => entry !== id)
        : [...draft.allowedAgents, id],
    });
  const reachable = (target: number) =>
    STAGES.every((_, index) => index >= target || teamStepReady(index, draft));
  const summary = teamSummary({
    coordinator: draft.coordinator ? agentName(draft.coordinator) : undefined,
    specialists: specialists
      .filter((agent) => agent.id !== draft.coordinator && draft.allowedAgents.includes(agent.id))
      .map((agent) => agent.name),
    environment: draft.defaultEnvironment || undefined,
    autonomy: draft.autonomy,
    maxParallelTasks: draft.maxParallelTasks,
    budget,
  });
  const last = stage === STAGES.length - 1;

  return (
    <Panel
      title={draft.version > 0 ? `Edit ${draft.name}` : "New Team"}
      action={
        <button className="button" onClick={close}>
          Cancel
        </button>
      }
    >
      <Timeline labels={STAGES} current={stage} canSelect={reachable} onSelect={setStage} />
      {error && <Notice tone="error">{error}</Notice>}
      <form
        className="wizard"
        onSubmit={(event) => {
          event.preventDefault();
          if (last) void save(draft);
          else setStage(stage + 1);
        }}
      >
        {stage === 0 && (
          <>
            <h2>Who works on it</h2>
            <p>Name the Team and choose the agent that leads each Work.</p>
            <label>
              Name
              <input
                required
                autoFocus
                value={draft.name}
                onChange={(event) =>
                  set({
                    name: event.target.value,
                    ...(idTouched ? {} : { id: slug(event.target.value) }),
                  })
                }
              />
            </label>
            <label>
              Identifier
              <input
                required
                disabled={draft.version > 0}
                value={draft.id}
                onChange={(event) => {
                  setIdTouched(true);
                  set({ id: event.target.value });
                }}
              />
              <small className="helper">
                Used by intake rules and the API. It cannot change later.
              </small>
            </label>
            <label>
              Coordinator
              <select
                required
                value={draft.coordinator}
                onChange={(event) => set({ coordinator: event.target.value })}
              >
                <option value="">Choose an agent</option>
                {agents.map((agent) => (
                  <option key={agent.id} value={agent.id}>
                    {agent.name}
                  </option>
                ))}
              </select>
              <small className="helper">
                It writes the requirements and the plan, and does the Tasks unless you add
                specialists.
              </small>
            </label>
            <fieldset>
              <legend>Specialists (optional)</legend>
              {!specialists.some((agent) => agent.id !== draft.coordinator) && (
                <small className="helper">
                  No other active agents yet. Create some under Agents and they appear here.
                </small>
              )}
              {specialists
                .filter((agent) => agent.id !== draft.coordinator)
                .map((agent) => (
                  <label key={agent.id} className="check">
                    <input
                      type="checkbox"
                      checked={draft.allowedAgents.includes(agent.id)}
                      onChange={() => toggleAgent(agent.id)}
                    />
                    {agent.name} · {agent.role}
                  </label>
                ))}
              <small className="helper">With none selected, every Task uses the coordinator.</small>
            </fieldset>
          </>
        )}
        {stage === 1 && (
          <>
            <h2>Where it runs</h2>
            <p>Pick the isolated environment and how many Tasks may run side by side.</p>
            <label>
              Environment
              <select
                required
                autoFocus
                value={draft.defaultEnvironment}
                onChange={(event) => set({ defaultEnvironment: event.target.value })}
              >
                <option value="">Choose an environment</option>
                {environments.map((id) => (
                  <option key={id} value={id}>
                    {id}
                  </option>
                ))}
              </select>
              <small className="helper">Environments are defined under Settings.</small>
            </label>
            <label>
              Tasks at the same time
              <input
                type="number"
                min={1}
                value={draft.maxParallelTasks ?? ""}
                onChange={(event) => set({ maxParallelTasks: number(event.target.value) })}
              />
              <small className="helper">Empty: the default.</small>
            </label>
          </>
        )}
        {stage === 2 && (
          <>
            <h2>What waits for you</h2>
            <p>
              For each step choose whether it goes on alone, waits for your approval, or is skipped.
            </p>
            <fieldset className="team-steps">
              <legend>Steps of a Work</legend>
              {TEAM_STEPS.map(([step, name, help]) => {
                const chosen = (draft.autonomy as Record<string, AutonomyMode>)[step];
                const effective = chosen ?? DEFAULT_AUTONOMY[step];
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
                            onClick={() =>
                              setMode(step, mode === DEFAULT_AUTONOMY[step] ? "" : mode)
                            }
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
                value={(draft.approvers ?? []).join(", ")}
                onChange={(event) => {
                  const approvers = event.target.value
                    .split(",")
                    .map((entry) => entry.trim())
                    .filter(Boolean);
                  set({ approvers: approvers.length ? approvers : undefined });
                }}
              />
              <small className="helper">Empty: approvals are given from the console only.</small>
            </label>
          </>
        )}
        {stage === 3 && (
          <>
            <h2>Limits</h2>
            <p>Everything here is optional. Empty means no limit, or the default.</p>
            <label className="check">
              <input
                type="checkbox"
                checked={draft.requireVerification ?? false}
                onChange={(event) => set({ requireVerification: event.target.checked })}
              />
              Require a passed verification before a pull request
            </label>
            <label>
              Correction Tasks per Work
              <input
                type="number"
                min={0}
                value={draft.maxFeedbackCorrections ?? ""}
                onChange={(event) => set({ maxFeedbackCorrections: number(event.target.value) })}
              />
              <small className="helper">How many times review feedback may add Tasks.</small>
            </label>
            <div className="field-row">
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
                Budget: executions
                <input
                  type="number"
                  min={1}
                  value={budget.maxExecutions ?? ""}
                  onChange={(event) => setBudget({ maxExecutions: number(event.target.value) })}
                />
              </label>
            </div>
            <small className="helper">
              Runs with no reported cost do not count toward the USD budget (some runtimes never
              report one): set a token or time budget too. Cached input tokens do not count toward
              the token budget.
            </small>
          </>
        )}
        {stage === 4 && (
          <>
            <h2>Review</h2>
            <p>
              This is how the Team will work. A save creates the next version; Works already running
              follow the latest one.
            </p>
            <div className="team-summary">
              <small>In plain words</small>
              <p>{summary}</p>
            </div>
          </>
        )}
        <div className="wizard-actions">
          <button
            type="button"
            className="button"
            disabled={stage === 0}
            onClick={() => setStage(stage - 1)}
          >
            Back
          </button>
          <button className="button button-primary" disabled={busy || !teamStepReady(stage, draft)}>
            {last ? "Save Team" : "Next"}
          </button>
        </div>
      </form>
    </Panel>
  );
}
