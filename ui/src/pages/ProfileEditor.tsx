import { useEffect, useState } from "react";
import type { IntakeRule, Profile } from "@overlord/core/domain";
import { api } from "../api";
import { useProviders, type Provider } from "../providers";
import { Notice, Panel } from "../components";

const blankRule = (): IntakeRule => ({
  id: "",
  version: 0,
  enabled: true,
  integrationId: "",
  match: {},
  priority: 0,
  profileId: "",
});

interface IntakeChoices {
  teams: { id: string; name: string }[];
  projects: { id: string; name: string }[];
}

const covers = (provider: Provider, integrationId: string) =>
  integrationId === provider.id || integrationId.startsWith(provider.id + ":");

/** What a provider offers for the organizations an integration covers; its bare id covers them all. */
async function intakeChoices(provider: Provider, integrationId: string): Promise<IntakeChoices> {
  const { organizations } = await api<{
    organizations: {
      id: string;
      teams: { id: string; key: string; name: string }[];
      projects: { id: string; name: string }[];
    }[];
  }>(provider.intakeChoicesPath!);
  const covered = organizations.filter(
    (entry) => integrationId === provider.id || integrationId === provider.id + ":" + entry.id,
  );
  return {
    teams: covered.flatMap((entry) =>
      entry.teams.map((team) => ({ id: team.id, name: team.name + " (" + team.key + ")" })),
    ),
    projects: covered.flatMap((entry) => entry.projects),
  };
}

/** A value saved earlier that the provider no longer lists stays visible, so saving does not silently drop it. */
const withCurrent = (choices: { id: string; name: string }[], current: string | undefined) =>
  current && !choices.some((entry) => entry.id === current)
    ? [...choices, { id: current, name: current + " (no longer listed)" }]
    : choices;

/** Edits Teams and Intake rules through the admin API; every save creates the next version (ADR 0017). */
export function ProfileEditor({
  profiles,
  rules,
  integrations,
  onSaved,
  section,
}: {
  profiles: readonly Profile[];
  rules: readonly IntakeRule[];
  integrations: readonly { id: string; label: string }[];
  onSaved: () => Promise<void>;
  section: "rules";
}) {
  const [rule, setRule] = useState<IntakeRule>(blankRule());
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [choices, setChoices] = useState<IntakeChoices | null>(null);
  const [choicesError, setChoicesError] = useState("");
  const providers = useProviders();
  const trackers = providers.filter((entry) => entry.intakeChoicesPath);
  const tracker = trackers.find((entry) => covers(entry, rule.integrationId));
  const fallback = trackers[0]?.id;
  useEffect(() => {
    if (fallback)
      setRule((draft) => ({ ...draft, integrationId: draft.integrationId || fallback }));
  }, [fallback, rule.integrationId]);
  useEffect(() => {
    let current = true;
    setChoicesError("");
    setChoices(null);
    if (tracker)
      intakeChoices(tracker, rule.integrationId)
        .then((found) => current && setChoices(found))
        .catch((reason) => current && setChoicesError(String(reason)));
    return () => {
      current = false;
    };
  }, [tracker, rule.integrationId]);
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
  return (
    <>
      {error && <Notice tone="error">{error}</Notice>}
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
              <select
                required
                value={rule.integrationId}
                onChange={(event) =>
                  setRule({
                    ...rule,
                    integrationId: event.target.value,
                    match: { ...rule.match, project: undefined, team: undefined },
                  })
                }
              >
                {integrations.map((entry) => (
                  <option key={entry.id} value={entry.id}>
                    {entry.label}
                  </option>
                ))}
                {!integrations.some((entry) => entry.id === rule.integrationId) && (
                  <option value={rule.integrationId}>{rule.integrationId} (not configured)</option>
                )}
              </select>
              {choicesError && (
                <small className="helper">
                  {tracker?.name} projects and teams are unavailable ({choicesError}); type their
                  ids.
                </small>
              )}
            </label>
            <label>
              {tracker?.name ?? "Tracker"} project
              {choices ? (
                <select
                  value={rule.match.project ?? ""}
                  onChange={(event) =>
                    setRule({
                      ...rule,
                      match: { ...rule.match, project: event.target.value || undefined },
                    })
                  }
                >
                  <option value="">Any project</option>
                  {withCurrent(choices.projects, rule.match.project).map((entry) => (
                    <option key={entry.id} value={entry.id}>
                      {entry.name}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  value={rule.match.project ?? ""}
                  onChange={(event) =>
                    setRule({
                      ...rule,
                      match: { ...rule.match, project: event.target.value || undefined },
                    })
                  }
                />
              )}
            </label>
            <label>
              {tracker?.name ?? "Tracker"} team
              {choices ? (
                <select
                  value={rule.match.team ?? ""}
                  onChange={(event) =>
                    setRule({
                      ...rule,
                      match: { ...rule.match, team: event.target.value || undefined },
                    })
                  }
                >
                  <option value="">Any team</option>
                  {withCurrent(choices.teams, rule.match.team).map((entry) => (
                    <option key={entry.id} value={entry.id}>
                      {entry.name}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  value={rule.match.team ?? ""}
                  onChange={(event) =>
                    setRule({
                      ...rule,
                      match: { ...rule.match, team: event.target.value || undefined },
                    })
                  }
                />
              )}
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
