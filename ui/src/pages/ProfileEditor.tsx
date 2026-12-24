import { useState } from "react";
import type { IntakeRule, Profile } from "@overlord/core/domain";
import { api } from "../api";
import { Notice, Panel } from "../components";

const blankRule = (): IntakeRule => ({
  id: "",
  version: 0,
  enabled: true,
  integrationId: "linear",
  match: {},
  priority: 0,
  profileId: "",
});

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
  integrations: readonly string[];
  onSaved: () => Promise<void>;
  section: "rules";
}) {
  const [rule, setRule] = useState<IntakeRule>(blankRule());
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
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
              <input
                required
                list="rule-integrations"
                value={rule.integrationId}
                onChange={(event) => setRule({ ...rule, integrationId: event.target.value })}
              />
              <datalist id="rule-integrations">
                {integrations.map((id) => (
                  <option key={id} value={id} />
                ))}
              </datalist>
              <small className="helper">
                `linear` covers every Linear workspace; `linear:&lt;workspace id&gt;` only one.
              </small>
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
