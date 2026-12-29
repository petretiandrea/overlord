import { useEffect, useState } from "react";
import type {
  InboundEventRecord,
  EnvironmentRecord,
  OrchestrationConfig,
  PersistentScope,
  Work,
} from "@overlord/core/domain";
import { useProviders } from "../providers";
import { api, ApiError, list } from "../api";
import { Badge, Empty, Notice, PageHeader, Panel } from "../components";
import { EnvironmentDefinitions } from "./EnvironmentDefinitions";
import { ProfileEditor } from "./ProfileEditor";
import { TeamsPage } from "./TeamWizard";

interface Configuration extends OrchestrationConfig {
  revision: number;
  workspaceRetention: { enabled: boolean };
}
interface Envelope {
  configuration: Configuration;
  editable: boolean;
}
const path = (value: string) => encodeURIComponent(value);
const ENVIRONMENTS_PAGE = 50;
export function OrchestrationPage({ view }: { view: "profiles" | "rules" | "environments" }) {
  const providers = useProviders();
  const [catalog, setCatalog] = useState<Envelope>();
  const [channels, setChannels] = useState<{ id: string; label: string }[]>([]);
  const [works, setWorks] = useState<Work[]>([]);
  const [environments, setEnvironments] = useState<EnvironmentRecord[]>([]);
  const [environmentCount, setEnvironmentCount] = useState(ENVIRONMENTS_PAGE);
  const [moreEnvironments, setMoreEnvironments] = useState(false);
  const [scopes, setScopes] = useState<PersistentScope[]>([]);
  const [unassigned, setUnassigned] = useState<InboundEventRecord[]>([]);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  async function refresh() {
    const [next, rows, pending] = await Promise.all([
      api<Envelope>("/orchestration/configuration"),
      // Only used to name the Work of an environment; an older one shows its id.
      list<Work>("/orchestration/works", 500),
      list<InboundEventRecord>("/routing/unassigned"),
    ]);
    setCatalog(next);
    setWorks(rows.items);
    setUnassigned(pending.items);
    if (view === "rules") {
      // The entry channels are integrations too, though none is saved in the settings.
      const automation = await api<{ webhooks: { id: string }[]; schedules: { id: string }[] }>(
        "/automation",
      );
      setChannels([
        { id: "webhook", label: "Every webhook" },
        ...automation.webhooks.map(({ id }) => ({ id: "webhook:" + id, label: "Webhook " + id })),
        { id: "schedule", label: "Every schedule" },
        ...automation.schedules.map(({ id }) => ({
          id: "schedule:" + id,
          label: "Schedule " + id,
        })),
      ]);
    }
    const optional = async <T,>(url: string, count?: number) => {
      try {
        return await list<T>(url, count);
      } catch (reason) {
        if (reason instanceof ApiError && reason.status === 503) return { items: [], more: false };
        throw reason;
      }
    };
    const [compute, owners] = await Promise.all([
      optional<EnvironmentRecord>("/orchestration/environments", environmentCount),
      optional<PersistentScope>("/orchestration/scopes"),
    ]);
    setEnvironments(compute.items);
    setMoreEnvironments(compute.more);
    setScopes(owners.items);
  }
  useEffect(() => {
    void refresh()
      .catch((reason: unknown) => setError(String(reason)))
      .finally(() => setLoading(false));
  }, [environmentCount]);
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
  return (
    <>
      <PageHeader
        eyebrow={view === "rules" ? "AUTO-START" : "SET UP"}
        title={view === "rules" ? "Intake rules" : view === "profiles" ? "Teams" : "Environments"}
        description={
          view === "rules"
            ? "An intake rule decides which incoming events (for example a Linear ticket assigned to the agent) start a Work, and which Team runs it. Without a matching rule the ticket stays waiting. Works you start by hand from the Works page choose their Team directly and do not use rules."
            : view === "profiles"
              ? "A Team is how a Work is run: which agent coordinates, where it runs, how much it may do alone (autonomy per step), how many Tasks run in parallel and how much it may spend. Create one first, then use it from the Works page or from an intake rule."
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
                    {record.reason === "No intake rule matches the event"
                      ? "No active rule matches this request. Check the rule's Integration (linear covers every Linear workspace), its Linear project and team (their ids, not their names) and that the rule is enabled."
                      : record.reason === "Ambiguous intake rules at equal specificity and priority"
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
            <>
              <Panel title="Active intake rules">
                <Notice>
                  A rule only decides when an event starts a Work and which Team applies. Create the
                  Team first, under Teams. A rule applies to new Works.
                </Notice>
                {catalog.configuration.intakeRules
                  .filter(
                    (rule) =>
                      !new URLSearchParams(location.search).get("profile") ||
                      rule.profileId === new URLSearchParams(location.search).get("profile"),
                  )
                  .map((rule) => (
                    <div className="orchestration-card" key={rule.id}>
                      <div className="actions-row">
                        <strong>
                          {rule.match.attributes?.trigger === "linear.project-comment"
                            ? "Mention in Linear project"
                            : rule.match.attributes?.trigger === "linear.issue"
                              ? "Issue assigned to the Linear bot"
                              : rule.id}
                        </strong>
                        <Badge value={rule.enabled ? "enabled" : "disabled"} />
                        <span>
                          {rule.match.project
                            ? `Project ${rule.match.project}`
                            : rule.match.team
                              ? `Team ${rule.match.team}`
                              : "All events from this entry point"}{" "}
                          · priority {rule.priority}
                        </span>
                      </div>
                      <p>
                        Team <strong>{rule.profileId}</strong>
                      </p>
                    </div>
                  ))}
                {!catalog.configuration.intakeRules.length && (
                  <Empty
                    title="No intake rules"
                    description="Without a matching rule a request stays waiting."
                  />
                )}
              </Panel>
              <ProfileEditor
                section="rules"
                profiles={catalog.configuration.profiles}
                rules={catalog.configuration.intakeRules}
                integrations={[
                  ...[
                    ...new Set(catalog.configuration.integrations.map((entry) => entry.provider)),
                  ].map((provider) => ({
                    id: provider,
                    label: "Every " + provider + " workspace",
                  })),
                  ...catalog.configuration.integrations.map((entry) => ({
                    id: entry.id,
                    label: entry.id,
                  })),
                  ...providers.flatMap(({ id, channel }) =>
                    channel ? [{ id, label: channel.ruleLabel }] : [],
                  ),
                  ...channels,
                ]}
                onSaved={refresh}
              />
            </>
          )}
          {view === "profiles" && (
            <>
              <TeamsPage
                profiles={catalog.configuration.profiles}
                agents={catalog.configuration.agents}
                environments={catalog.configuration.environments.map((env) => env.id)}
                onSaved={refresh}
              />
            </>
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
                {moreEnvironments && (
                  <button
                    className="button"
                    disabled={busy}
                    onClick={() => setEnvironmentCount((count) => count + ENVIRONMENTS_PAGE)}
                  >
                    Show older environments
                  </button>
                )}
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
