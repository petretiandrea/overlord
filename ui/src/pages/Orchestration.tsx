import { useEffect, useState } from "react";
import type {
  Binding,
  InboundEventRecord,
  EnvironmentRecord,
  OrchestrationConfig,
  PersistentScope,
  Work,
} from "@overlord/core/domain";
import { defaultPolicySet } from "@overlord/core/domain";
import { api, ApiError } from "../api";
import { Badge, Empty, Notice, PageHeader, Panel } from "../components";
import { OptionHelp, lifecycleHelp } from "../FormHelp";
import { EnvironmentDefinitions } from "./EnvironmentDefinitions";

interface Configuration extends OrchestrationConfig {
  revision: number;
  workspaceRetention: { enabled: boolean };
}
interface Envelope {
  configuration: Configuration;
  editable: boolean;
}
const path = (value: string) => encodeURIComponent(value);
const blank = (config: Configuration): Binding => ({
  id: "",
  version: 1,
  integrationId:
    config.integrations.find((entry) => entry.id.startsWith("linear:"))?.id ??
    config.integrations.find((entry) => entry.provider === "linear")?.id ??
    "",
  enabled: true,
  match: { attributes: { trigger: "linear.issue" } },
  priority: 0,
  agentId: config.agents[0]?.id ?? "",
  workspaceId: config.workspaces[0]?.id ?? "",
  environmentId:
    config.environments.find((entry) => entry.id === "codex-default")?.id ??
    config.environments[0]?.id ??
    "",
  policies: { ...structuredClone(defaultPolicySet), postExecution: { comment: true } },
});

export function OrchestrationPage({ view }: { view: "rules" | "environments" }) {
  const [catalog, setCatalog] = useState<Envelope>();
  const [works, setWorks] = useState<Work[]>([]);
  const [environments, setEnvironments] = useState<EnvironmentRecord[]>([]);
  const [scopes, setScopes] = useState<PersistentScope[]>([]);
  const [unassigned, setUnassigned] = useState<InboundEventRecord[]>([]);
  const [linear, setLinear] = useState<{
    organizations: {
      id: string;
      name: string;
      teams: { id: string; name: string }[];
      projects: { id: string; name: string }[];
    }[];
  }>({ organizations: [] });
  const [form, setForm] = useState<Binding>();
  const [revision, setRevision] = useState(0);
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  async function refresh() {
    const [next, rows, pending] = await Promise.all([
      api<Envelope>("/orchestration/configuration"),
      api<Work[]>("/orchestration/works"),
      api<InboundEventRecord[]>("/routing/unassigned"),
    ]);
    setCatalog(next);
    setWorks(rows);
    setUnassigned(pending);
    const optional = async <T,>(url: string): Promise<T[]> => {
      try {
        return await api<T[]>(url);
      } catch (reason) {
        if (reason instanceof ApiError && reason.status === 503) return [];
        throw reason;
      }
    };
    const [compute, owners] = await Promise.all([
      optional<EnvironmentRecord>("/orchestration/environments"),
      optional<PersistentScope>("/orchestration/scopes"),
    ]);
    setEnvironments(compute);
    setScopes(owners);
  }
  useEffect(() => {
    void api<{
      organizations: {
        id: string;
        name: string;
        teams: { id: string; name: string }[];
        projects: { id: string; name: string }[];
      }[];
    }>("/linear/trigger-catalog")
      .then(setLinear)
      .catch(() => {});
    void refresh()
      .catch((reason: unknown) => setError(String(reason)))
      .finally(() => setLoading(false));
  }, []);
  async function run(operation: () => Promise<unknown>) {
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await operation();
      await refresh();
      setMessage("Operation completed.");
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusy(false);
    }
  }
  const post = (url: string, body: unknown = {}) =>
    api(url, { method: "POST", body: JSON.stringify(body) });
  function edit(binding?: Binding) {
    if (!catalog) return;
    setForm(binding ? structuredClone(binding) : blank(catalog.configuration));
    setRevision(catalog.configuration.revision);
    setEditing(Boolean(binding));
  }
  function lifecycle(patch: Partial<Binding["policies"]["environmentLifecycle"]>) {
    if (!form) return;
    setForm({
      ...form,
      policies: {
        ...form.policies,
        environmentLifecycle: { ...form.policies.environmentLifecycle, ...patch },
      },
    });
  }
  const agentLabel = (id: string) =>
    catalog?.configuration.agents.find((agent) => agent.id === id)?.name ?? id;
  return (
    <>
      <PageHeader
        eyebrow={view === "rules" ? "AUTO-START" : "CONFIGURATION"}
        title={view === "rules" ? "Linear Rules" : "Environments"}
        description={
          view === "rules"
            ? "When a Linear ticket is assigned to the agent or mentions it, a rule decides which agent works, with which files and in which environment. Without a matching rule the ticket stays waiting. Works started manually from the Works page do not go through here."
            : "An environment is the isolated machine the agent works in. Here you define which tools it starts with (image, installation, tests) and see the ones active right now."
        }
        action={
          <button className="button" disabled={busy || loading} onClick={() => void run(refresh)}>
            Refresh
          </button>
        }
      />
      {error && <Notice tone="error">{error}</Notice>}
      {message && <Notice tone="success">{message}</Notice>}
      {loading ? (
        <Notice>Loading orchestration…</Notice>
      ) : !catalog ? (
        <Empty
          title="Configuration unavailable"
          description="For everyday use, open Works or Agents. This section requires the administrative configuration in orchestration.json."
        />
      ) : (
        <>
          {view === "rules" && unassigned.length > 0 && (
            <Panel title="Requests without a rule">
              <p>No agent started. Fix the rule, then reprocess the request.</p>
              {unassigned.map((record) => (
                <article className="orchestration-card" key={record.event.id}>
                  <strong>{record.event.resource.display ?? record.event.resource.id}</strong>
                  <p>
                    {record.reason === "No configured binding matches resource"
                      ? "No active rule matches this request."
                      : record.reason === "Ambiguous bindings at equal specificity and priority"
                        ? "Several rules have the same scope and priority: make the choice unambiguous."
                        : record.reason}
                  </p>
                  <button
                    className="button"
                    disabled={busy}
                    onClick={() =>
                      void run(() => post(`/routing/events/${path(record.event.id)}/retry`))
                    }
                  >
                    Reprocess after fixing
                  </button>
                </article>
              ))}
            </Panel>
          )}
          {view === "rules" && (
            <Panel
              title="Assignment rules"
              action={
                <button
                  className="button"
                  disabled={!catalog.editable || busy}
                  onClick={() => edit()}
                >
                  New rule
                </button>
              }
            >
              <Notice>
                Each rule links an entry point, agent, workspace and environment. Changes apply to
                new Works. Create or edit agents under <a href="/app/agents">Agents</a>;
                repositories come from the GitHub catalog; environments are on the{" "}
                <a href="/app/environments">Environments</a> page.
              </Notice>
              {new URLSearchParams(location.search).get("agent") && (
                <Notice>
                  Agent filter: {agentLabel(new URLSearchParams(location.search).get("agent")!)}.{" "}
                  <a href="/app/orchestration">Show all rules</a>
                </Notice>
              )}
              {catalog.configuration.bindings
                .filter(
                  (binding) =>
                    !new URLSearchParams(location.search).get("agent") ||
                    binding.agentId === new URLSearchParams(location.search).get("agent"),
                )
                .map((binding) => (
                  <div className="orchestration-card" key={binding.id}>
                    <div className="actions-row">
                      <strong>
                        {binding.match.attributes?.trigger === "linear.project-comment"
                          ? "Mention in Linear project"
                          : binding.match.attributes?.trigger === "linear.issue"
                            ? "Issue assigned to the Linear bot"
                            : binding.id}
                      </strong>
                      <Badge value={binding.enabled ? "enabled" : "disabled"} />
                      <span>
                        {binding.match.project
                          ? `Project ${binding.match.project}`
                          : binding.match.team
                            ? `Team ${binding.match.team}`
                            : "All events from this entry point"}{" "}
                        · priority {binding.priority}
                      </span>
                      <button
                        className="button"
                        disabled={!catalog.editable || busy}
                        onClick={() => edit(binding)}
                      >
                        Edit
                      </button>
                    </div>
                    <p>
                      Agent <strong>{agentLabel(binding.agentId)}</strong> · workspace{" "}
                      <strong>{binding.workspaceId}</strong> · environment{" "}
                      <strong>{binding.environmentId}</strong>
                    </p>
                    {catalog.configuration.agents.find((agent) => agent.id === binding.agentId)
                      ?.enabled === false && (
                      <p className="helper">
                        Agent disabled: this rule does not start new Works until you re-enable it
                        under Agents.
                      </p>
                    )}
                  </div>
                ))}
              {form && (
                <form
                  className="form-grid orchestration-card"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void run(async () => {
                      await api(`/orchestration/bindings/${path(form.id)}`, {
                        method: "PUT",
                        body: JSON.stringify({ expectedRevision: revision, binding: form }),
                      });
                      setForm(undefined);
                    });
                  }}
                >
                  <label>
                    Rule name (ID)
                    <input
                      required
                      disabled={editing}
                      value={form.id}
                      onChange={(event) => setForm({ ...form, id: event.target.value })}
                    />
                  </label>
                  {(
                    [
                      ["integrationId", "integrations", "Request entry point"],
                      ["agentId", "agents", "Agent"],
                      ["workspaceId", "workspaces", "Workspace"],
                      ["environmentId", "environments", "Environment"],
                    ] as const
                  ).map(([field, collection, label]) => (
                    <label key={field}>
                      {label}
                      <select
                        required
                        value={form[field]}
                        onChange={(event) => setForm({ ...form, [field]: event.target.value })}
                      >
                        {catalog.configuration[collection]
                          .filter(
                            (entry) =>
                              collection !== "integrations" ||
                              catalog.configuration.integrations.find(
                                (integration) => integration.id === entry.id,
                              )?.provider === "linear",
                          )
                          .map((entry) => (
                            <option
                              key={entry.id}
                              value={entry.id}
                              disabled={
                                collection === "agents" &&
                                catalog.configuration.agents.find((agent) => agent.id === entry.id)
                                  ?.enabled === false
                              }
                            >
                              {collection === "agents"
                                ? agentLabel(entry.id)
                                : collection === "integrations"
                                  ? (linear.organizations.find(
                                      (org) => "linear:" + org.id === entry.id,
                                    )?.name ?? entry.id)
                                  : collection === "workspaces" &&
                                      catalog.configuration.workspaces.find(
                                        (workspace) => workspace.id === entry.id,
                                      )?.provider === "directory"
                                    ? "Local workspace · " + entry.id
                                    : entry.id}
                              {collection === "agents" &&
                              catalog.configuration.agents.find((agent) => agent.id === entry.id)
                                ?.enabled === false
                                ? " (disabled)"
                                : ""}
                            </option>
                          ))}
                      </select>
                    </label>
                  ))}
                  <label>
                    Reference repositories · optional
                    <input
                      value={(form.repositoryHints ?? []).join(", ")}
                      onChange={(event) =>
                        setForm({
                          ...form,
                          repositoryHints: event.target.value
                            .split(",")
                            .map((value) => value.trim())
                            .filter(Boolean),
                        })
                      }
                      placeholder="owner/backend, frontend"
                    />
                  </label>
                  <p className="helper">
                    The workspace manages files and isolation. These references guide the agent:
                    repositories can be searched for and added during the Work, more than one if
                    needed.
                  </p>
                  <label>
                    When to start
                    <select
                      value={form.match.attributes?.trigger ?? ""}
                      onChange={(event) =>
                        setForm({
                          ...form,
                          match: {
                            ...form.match,
                            attributes: {
                              ...Object.fromEntries(
                                Object.entries(form.match.attributes ?? {}).filter(
                                  ([key]) => key !== "trigger",
                                ),
                              ),
                              ...(event.target.value ? { trigger: event.target.value } : {}),
                            },
                          },
                        })
                      }
                    >
                      <option value="">Any matching request</option>
                      <option value="linear.issue">Issue assigned to the Linear bot</option>
                      <option value="linear.project-comment">
                        Mention in Linear project comments
                      </option>
                    </select>
                  </label>
                  <p className="helper">
                    Issue: starts when the bot is delegated on an issue. Mention: starts from a
                    project comment that mentions the bot. Any request: both types. The entry point
                    identifies the organization connected under Connections.
                  </p>
                  <p className="helper">
                    The goal comes from the request and the agent's instructions. PRs and Linear
                    updates are completed through tools during the Work.
                  </p>
                  <label className="checkbox-row">
                    <input
                      type="checkbox"
                      checked={form.policies.postExecution?.comment ?? false}
                      onChange={(event) =>
                        setForm({
                          ...form,
                          policies: {
                            ...form.policies,
                            postExecution: {
                              ...form.policies.postExecution,
                              comment: event.target.checked,
                            },
                          },
                        })
                      }
                    />
                    Also post the reply on Linear
                  </label>
                  <p className="helper">
                    The most specific scope wins. With equal scope, the higher priority wins; a
                    complete tie blocks the start and needs fixing. Changes apply to new Works.
                    Later requests resume the initial settings.
                  </p>
                  {(["project", "team"] as const).map((field) => {
                    const organization = linear.organizations.find(
                      (org) => form.integrationId === "linear:" + org.id,
                    );
                    const options = (organization ? [organization] : linear.organizations).flatMap(
                      (org) => (field === "project" ? org.projects : org.teams),
                    );
                    const selected = form.match[field] ?? "";
                    return (
                      <label key={field}>
                        {field === "project" ? "Linear project" : "Linear team"} · optional
                        {options.length ? (
                          <select
                            value={selected}
                            onChange={(event) =>
                              setForm({
                                ...form,
                                match: { ...form.match, [field]: event.target.value || undefined },
                              })
                            }
                          >
                            <option value="">Any</option>
                            {selected && !options.some((option) => option.id === selected) && (
                              <option value={selected}>{selected} · not in catalog</option>
                            )}
                            {options.map((option) => (
                              <option key={option.id} value={option.id}>
                                {option.name}
                              </option>
                            ))}
                          </select>
                        ) : (
                          <input
                            placeholder="Linear ID, or empty for all"
                            value={selected}
                            onChange={(event) =>
                              setForm({
                                ...form,
                                match: { ...form.match, [field]: event.target.value || undefined },
                              })
                            }
                          />
                        )}
                      </label>
                    );
                  })}
                  <p className="helper">
                    Project and team limit the events the rule applies to. If empty, it applies to
                    the whole selected entry point. A Linear project ID is not a repository name.
                  </p>
                  <label>
                    Priority
                    <input
                      type="number"
                      required
                      value={form.priority}
                      onChange={(event) =>
                        setForm({ ...form, priority: event.target.valueAsNumber })
                      }
                    />
                  </label>
                  <label>
                    How to reuse the environment
                    <select
                      aria-describedby="lifecycle-help"
                      value={form.policies.environmentLifecycle.mode}
                      onChange={(event) =>
                        lifecycle({
                          mode: event.target
                            .value as Binding["policies"]["environmentLifecycle"]["mode"],
                          persistent:
                            event.target.value === "persistent"
                              ? { key: "", principalId: "" }
                              : undefined,
                        })
                      }
                    >
                      {lifecycleHelp.map((option) => (
                        <option key={option.value} value={option.value}>
                          {option.label}
                        </option>
                      ))}
                    </select>
                  </label>
                  <OptionHelp
                    id="lifecycle-help"
                    options={lifecycleHelp}
                    selected={form.policies.environmentLifecycle.mode}
                  />
                  <label>
                    Shut down after inactivity (minutes)
                    <input
                      type="number"
                      min="0"
                      step="any"
                      required
                      value={form.policies.environmentLifecycle.idleTimeoutMs / 60000}
                      onChange={(event) =>
                        lifecycle({ idleTimeoutMs: Math.round(event.target.valueAsNumber * 60000) })
                      }
                    />
                  </label>
                  <label>
                    Maximum environment lifetime (hours)
                    <input
                      type="number"
                      min="0"
                      step="any"
                      required
                      value={form.policies.environmentLifecycle.maxLifetimeMs / 3600000}
                      onChange={(event) =>
                        lifecycle({
                          maxLifetimeMs: Math.round(event.target.valueAsNumber * 3600000),
                        })
                      }
                    />
                  </label>
                  <p className="helper">
                    Both limits must be greater than zero. When a limit is reached the environment
                    is shut down, but files are kept. Persistent environments have a maximum
                    lifetime of 720 hours (30 days).
                  </p>
                  {form.policies.environmentLifecycle.persistent &&
                    (
                      [
                        ["key", "Persistent reservation name"],
                        ["principalId", "Owner identity"],
                      ] as const
                    ).map(([field, label]) => (
                      <label key={field}>
                        {label}
                        <input
                          required
                          maxLength={128}
                          value={form.policies.environmentLifecycle.persistent![field]}
                          onChange={(event) =>
                            lifecycle({
                              persistent: {
                                ...form.policies.environmentLifecycle.persistent!,
                                [field]: event.target.value,
                              },
                            })
                          }
                        />
                      </label>
                    ))}
                  <label className="checkbox-row">
                    <input
                      type="checkbox"
                      checked={form.enabled}
                      onChange={(event) => setForm({ ...form, enabled: event.target.checked })}
                    />{" "}
                    Enabled
                  </label>
                  <div className="actions-row">
                    <button className="button button-primary" disabled={busy}>
                      Save
                    </button>
                    <button type="button" className="button" onClick={() => setForm(undefined)}>
                      Close editor
                    </button>
                    {editing && (
                      <button
                        type="button"
                        className="button"
                        disabled={busy}
                        onClick={() =>
                          void run(async () => {
                            await api(`/orchestration/bindings/${path(form.id)}`, {
                              method: "DELETE",
                              body: JSON.stringify({ expectedRevision: revision }),
                            });
                            setForm(undefined);
                          })
                        }
                      >
                        Delete rule
                      </button>
                    )}
                  </div>
                </form>
              )}
            </Panel>
          )}
          {view === "environments" && (
            <>
              <EnvironmentDefinitions />
              <Panel
                title="Running environments"
                action={
                  <button
                    className="button"
                    disabled={busy}
                    onClick={() => void run(() => post("/orchestration/reconcile"))}
                  >
                    Check status and expiry
                  </button>
                }
              >
                {!environments.length && (
                  <Empty
                    title="No environments"
                    description="Environments are created when requests run."
                  />
                )}
                {environments.map((record) => (
                  <div className="orchestration-card" key={record.instance.id}>
                    <div className="actions-row">
                      <strong>{record.instance.backend}</strong>
                      <Badge value={record.instance.state} />
                    </div>
                    <p>
                      Work{" "}
                      {works.find((work) => work.id === record.workId)?.resource.display ??
                        record.workId}
                    </p>
                    <p>Expires {new Date(record.instance.expiresAt).toLocaleString("en-US")}</p>
                    <details>
                      <summary>Technical identifiers</summary>
                      <p>
                        Environment ID: <code>{record.instance.id}</code>
                      </p>
                      <p>
                        Scope: <code>{record.instance.scope.key}</code>
                      </p>
                    </details>
                    {record.error && <Notice tone="error">{record.error}</Notice>}
                    <div className="actions-row">
                      <button
                        className="button"
                        disabled={busy || record.instance.state === "terminated"}
                        onClick={() =>
                          void run(() =>
                            post(
                              `/orchestration/environments/${path(record.instance.id)}/terminate`,
                            ),
                          )
                        }
                      >
                        Stop environment
                      </button>
                      {record.instance.state === "busy" && (
                        <button
                          className="button"
                          disabled={busy}
                          onClick={() =>
                            void run(() =>
                              post(
                                `/orchestration/environments/${path(record.instance.id)}/terminate`,
                                { force: true },
                              ),
                            )
                          }
                        >
                          Force-stop execution
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </Panel>
              <Panel title="Persistent environment reservations">
                <Notice>
                  A reservation belongs to a single Work and owner. You can release it only after
                  closing the Work and stopping all of its environments.
                </Notice>
                {!scopes.length && (
                  <Empty
                    title="No persistent reservations"
                    description="Reservations appear when you run a Work with a Persistent and dedicated rule."
                  />
                )}
                {scopes.map((scope) => (
                  <div
                    className="orchestration-card"
                    key={`${scope.tenantId}:${scope.principalId}:${scope.key}`}
                  >
                    <strong>{scope.key}</strong>
                    <p>
                      Integration {scope.tenantId} · owner {scope.principalId} · Work {scope.workId}
                    </p>
                    <button
                      className="button"
                      disabled={busy}
                      onClick={() => void run(() => post("/orchestration/scopes/release", scope))}
                    >
                      Release reservation
                    </button>
                  </div>
                ))}
              </Panel>
            </>
          )}
        </>
      )}
    </>
  );
}
