import { useCallback, useEffect, useState } from "react";
import { api, ApiError } from "../api";
import { Badge, Empty, Notice, PageHeader, Panel } from "../components";
import { useRuntimes } from "../runtimes";

type Permission = "read" | "write";
type PermissionSet = Partial<Record<string, Permission>>;
interface GithubSettings {
  permissions: PermissionSet;
  repositories?: Record<string, PermissionSet>;
}
interface ExecutionSettings {
  enabled: boolean;
  maxConcurrent: number;
  runTimeoutMs: number;
  resumableIdleMs: number;
  closeWaitingAfterMs: number;
  maxAttempts: number;
  allowNetworkEgress: boolean;
  maxFollowUps: number;
  feedbackOwners: string[];
  allowedCredentials: string[];
  allowedActions: string[];
  github?: GithubSettings;
}
interface SettingsView {
  revision: number;
  sections: {
    execution: ExecutionSettings;
    environmentManagement: { enabled: boolean };
    workspaceRetention: { enabled: boolean; archiveAfterMs: number; releaseAfterMs: number };
    dataRetention: { enabled: boolean; afterMs: number };
    backends: Record<string, { enabled: boolean }>;
    sshBackends: unknown[];
    outboundIntegrations: unknown[];
  };
  pendingRestart: string[];
  /** The backends the `backends` section switches on and off. */
  backends: { id: string; label: string }[];
}
interface AuditEntry {
  id: number;
  section: string;
  version: number;
  revision: number;
  before?: unknown;
  after: unknown;
  at: string;
}

/** Loads the controller settings and saves one section at a time against the revision that was read. */
function useSettings() {
  const [view, setView] = useState<SettingsView>();
  const [message, setMessage] = useState<{ tone: "success" | "error"; text: string }>();
  const [busy, setBusy] = useState(false);
  const reload = useCallback(
    () =>
      api<SettingsView>("/settings")
        .then(setView)
        .catch((reason: unknown) => setMessage({ tone: "error", text: String(reason) })),
    [],
  );
  useEffect(() => {
    void reload();
  }, [reload]);
  async function save(section: string, value: unknown, done: string) {
    if (!view) return;
    setBusy(true);
    setMessage(undefined);
    try {
      setView(
        await api<SettingsView>(`/settings/${section}`, {
          method: "PUT",
          body: JSON.stringify({ expectedRevision: view.revision, value }),
        }),
      );
      setMessage({ tone: "success", text: done });
    } catch (reason) {
      setMessage({
        tone: "error",
        text: reason instanceof ApiError ? reason.message : String(reason),
      });
      if (reason instanceof ApiError && reason.status === 409) void reload();
    } finally {
      setBusy(false);
    }
  }
  async function restart() {
    setBusy(true);
    try {
      await api("/settings/restart", { method: "POST" });
      setMessage({ tone: "success", text: "Restarting: the console reconnects in a few seconds." });
      setTimeout(() => location.reload(), 8000);
    } catch (reason) {
      setMessage({
        tone: "error",
        text: reason instanceof ApiError ? reason.message : String(reason),
      });
      setBusy(false);
    }
  }
  return { view, message, busy, save, restart };
}

function Feedback({ settings }: { settings: ReturnType<typeof useSettings> }) {
  const { view, message, busy, restart } = settings;
  return (
    <>
      {message && <Notice tone={message.tone}>{message.text}</Notice>}
      {view && view.pendingRestart.length > 0 && (
        <Notice tone="ask">
          Saved, applies after a restart: {view.pendingRestart.join(", ")}.{" "}
          <button className="button" disabled={busy} onClick={() => void restart()}>
            Restart the controller
          </button>{" "}
          The restart is refused while a Work is running.
        </Notice>
      )}
    </>
  );
}

const CREDENTIALS: [string, string][] = [
  ["repository.write", "Push to the repository (git)"],
  ["github.write", "Use the GitHub App token (pull requests, issues)"],
  ["linear.write", "Write to Linear (comments, status)"],
  ["linear.read", "Read Linear"],
  ["slack.write", "Post to Slack"],
];
const ACTIONS: [string, string][] = [
  ["resource.comment", "Comment on the issue it came from"],
  ["pull_request.ensure", "Open or update the pull request"],
  ["resource.link", "Link the pull request to the issue"],
  ["resource.update", "Change the issue status"],
  ["linear.mcp", "Use Linear tools while working"],
  ["github.cli", "Run gh and git with the GitHub token"],
  ["reply.post", "Answer where the request was made"],
];
const PERMISSIONS: [string, string][] = [
  ["contents", "Code: read or push branches"],
  ["pull_requests", "Pull requests: open and update"],
  ["issues", "Issues: comment"],
  ["checks", "Checks: read the CI result"],
  ["statuses", "Statuses: read the CI result"],
  ["actions", "Actions: read workflow runs and logs"],
  ["workflows", "Workflows: create or change .github/workflows"],
];
const DEFAULT_PERMISSIONS: PermissionSet = { contents: "write", pull_requests: "write" };

function Choice({
  options,
  selected,
  onChange,
}: {
  options: [string, string][];
  selected: string[];
  onChange: (next: string[]) => void;
}) {
  const known = new Set(options.map(([id]) => id));
  const extra = selected.filter((id) => !known.has(id)).map((id): [string, string] => [id, id]);
  return (
    <div className="check-list">
      {[...options, ...extra].map(([id, label]) => (
        <label className="checkbox-row" key={id}>
          <input
            type="checkbox"
            checked={selected.includes(id)}
            onChange={(event) =>
              onChange(
                event.target.checked ? [...selected, id] : selected.filter((entry) => entry !== id),
              )
            }
          />
          <span>
            {label} <code>{id}</code>
          </span>
        </label>
      ))}
    </div>
  );
}

function PermissionRow({
  value,
  onChange,
}: {
  value: PermissionSet;
  onChange: (next: PermissionSet) => void;
}) {
  return (
    <div className="permission-grid">
      {PERMISSIONS.map(([key, label]) => (
        <label key={key}>
          <span>{label}</span>
          <select
            value={value[key] ?? ""}
            onChange={(event) => {
              const next = { ...value };
              if (event.target.value) next[key] = event.target.value as Permission;
              else delete next[key];
              onChange(next);
            }}
          >
            <option value="">No access</option>
            <option value="read">Read</option>
            <option value="write">Read and write</option>
          </select>
        </label>
      ))}
    </div>
  );
}

/** What the agent may use and do, and which GitHub permissions its token carries. */
export function SecuritySettings() {
  const settings = useSettings();
  const { view, busy, save } = settings;
  const [credentials, setCredentials] = useState<string[]>([]);
  const logins = useRuntimes().map((runtime): [string, string] => [
    runtime.credential,
    `Use the ${runtime.name} login`,
  ]);
  const [actions, setActions] = useState<string[]>([]);
  const [github, setGithub] = useState<GithubSettings>({ permissions: DEFAULT_PERMISSIONS });
  const [repository, setRepository] = useState("");
  useEffect(() => {
    if (!view) return;
    setCredentials(view.sections.execution.allowedCredentials);
    setActions(view.sections.execution.allowedActions);
    setGithub(view.sections.execution.github ?? { permissions: DEFAULT_PERMISSIONS });
  }, [view]);
  if (!view) return <Feedback settings={settings} />;
  const repositories = github.repositories ?? {};
  const addRepository = () => {
    const name = repository.trim();
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(name)) return;
    setGithub({
      ...github,
      repositories: { ...repositories, [name]: { ...github.permissions } },
    });
    setRepository("");
  };
  return (
    <>
      <PageHeader
        title="Security"
        description="What an agent may use and do, and the GitHub permissions its token carries. Changes apply to the next execution; running ones keep what they started with."
      />
      <Feedback settings={settings} />
      <Panel
        title="What an agent may use and do"
        action={
          <button
            className="button button-primary"
            disabled={busy}
            onClick={() =>
              void save(
                "execution",
                { allowedCredentials: credentials, allowedActions: actions },
                "Saved. The next execution uses these.",
              )
            }
          >
            Save
          </button>
        }
      >
        <h3>Credentials</h3>
        <Choice
          options={[...logins, ...CREDENTIALS]}
          selected={credentials}
          onChange={setCredentials}
        />
        <h3>Actions</h3>
        <Choice options={ACTIONS} selected={actions} onChange={setActions} />
      </Panel>
      <Panel
        title="GitHub permissions"
        action={
          <button
            className="button button-primary"
            disabled={busy}
            onClick={() =>
              void save("execution", { github }, "Saved. The next token carries these.")
            }
          >
            Save
          </button>
        }
      >
        <p>
          The token the agent receives is limited to one repository and to these permissions. A
          permission also has to be granted to the GitHub App (
          <em>Settings → Developer settings → GitHub Apps → Permissions</em>) and accepted on the
          installation, otherwise GitHub does not issue it. A repository listed below uses its own
          set <strong>instead of</strong> the default.
        </p>
        <h3>Default for every repository</h3>
        <PermissionRow
          value={github.permissions}
          onChange={(permissions) => setGithub({ ...github, permissions })}
        />
        {Object.entries(repositories).map(([name, set]) => (
          <div key={name}>
            <div className="actions-row">
              <h3>{name}</h3>
              <button
                className="button"
                onClick={() => {
                  const rest = { ...repositories };
                  delete rest[name];
                  setGithub({ ...github, repositories: rest });
                }}
              >
                Remove
              </button>
            </div>
            <PermissionRow
              value={set}
              onChange={(next) =>
                setGithub({ ...github, repositories: { ...repositories, [name]: next } })
              }
            />
          </div>
        ))}
        <div className="actions-row">
          <input
            aria-label="Repository, as owner/name"
            placeholder="owner/repository"
            value={repository}
            onChange={(event) => setRepository(event.target.value)}
          />
          <button className="button" onClick={addRepository}>
            Add a repository
          </button>
        </div>
      </Panel>
    </>
  );
}

/** Execution limits, retention and remote backends. */
export function LimitsSettings() {
  const settings = useSettings();
  const { view, busy, save } = settings;
  const [limits, setLimits] = useState<ExecutionSettings>();
  const [retention, setRetention] = useState({
    enabled: false,
    archiveAfterMs: 172800000,
    releaseAfterMs: 604800000,
  });
  const [data, setData] = useState({ enabled: false, afterMs: 2592000000 });
  const [management, setManagement] = useState(false);
  const [backends, setBackends] = useState<Record<string, { enabled: boolean }>>({});
  const [ssh, setSsh] = useState("[]");
  const [outbound, setOutbound] = useState("[]");
  const [problem, setProblem] = useState("");
  useEffect(() => {
    if (!view) return;
    setLimits(view.sections.execution);
    setRetention(view.sections.workspaceRetention);
    setData(view.sections.dataRetention);
    setManagement(view.sections.environmentManagement.enabled);
    setBackends(view.sections.backends);
    setSsh(JSON.stringify(view.sections.sshBackends, null, 2));
    setOutbound(JSON.stringify(view.sections.outboundIntegrations, null, 2));
  }, [view]);
  if (!view || !limits) return <Feedback settings={settings} />;
  const number = (key: keyof ExecutionSettings, label: string, scale = 1, min = 0) => (
    <label>
      <span>{label}</span>
      <input
        type="number"
        min={min}
        value={Math.round((limits[key] as number) / scale)}
        onChange={(event) => setLimits({ ...limits, [key]: Number(event.target.value) * scale })}
      />
    </label>
  );
  const saveJson = (section: string, text: string) => {
    try {
      setProblem("");
      void save(section, JSON.parse(text), "Saved.");
    } catch {
      setProblem("That is not valid JSON.");
    }
  };
  return (
    <>
      <PageHeader
        title="Limits and backends"
        description="How many Works run at once, how long they may take, how long folders are kept, and the remote machines Overlord can use."
      />
      <Feedback settings={settings} />
      <Panel
        title="Execution"
        action={
          <button
            className="button button-primary"
            disabled={busy}
            onClick={() =>
              void save(
                "execution",
                {
                  enabled: limits.enabled,
                  maxConcurrent: limits.maxConcurrent,
                  runTimeoutMs: limits.runTimeoutMs,
                  resumableIdleMs: limits.resumableIdleMs,
                  closeWaitingAfterMs: limits.closeWaitingAfterMs,
                  maxAttempts: limits.maxAttempts,
                  allowNetworkEgress: limits.allowNetworkEgress,
                  maxFollowUps: limits.maxFollowUps,
                  feedbackOwners: limits.feedbackOwners,
                },
                "Saved.",
              )
            }
          >
            Save
          </button>
        }
      >
        <div className="form-grid">
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={limits.enabled}
              onChange={(event) => setLimits({ ...limits, enabled: event.target.checked })}
            />
            <span>Run Works</span>
          </label>
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={limits.allowNetworkEgress}
              onChange={(event) =>
                setLimits({ ...limits, allowNetworkEgress: event.target.checked })
              }
            />
            <span>Agents may reach the internet</span>
          </label>
          {number("maxConcurrent", "Works at once", 1, 1)}
          {number("runTimeoutMs", "Minutes before an execution is stopped", 60000, 1)}
          {number(
            "resumableIdleMs",
            "Minutes an environment stays up after a run that a new one can resume",
            60000,
            0,
          )}
          {number(
            "closeWaitingAfterMs",
            "Days a waiting Work stays open with no reply (0: never closed)",
            86_400_000,
            0,
          )}
          {number("maxAttempts", "Attempts per execution", 1, 1)}
          {number("maxFollowUps", "Follow-ups on a pull request", 1, 0)}
          <label>
            <span>People whose review comments the agent follows</span>
            <input
              value={limits.feedbackOwners.join(", ")}
              placeholder="GitHub logins, separated by commas"
              onChange={(event) =>
                setLimits({
                  ...limits,
                  feedbackOwners: event.target.value
                    .split(",")
                    .map((entry) => entry.trim())
                    .filter(Boolean),
                })
              }
            />
          </label>
        </div>
      </Panel>
      <Panel
        title="Folders and environments"
        action={
          <button
            className="button button-primary"
            disabled={busy}
            onClick={() => {
              void save("workspaceRetention", retention, "Saved.")
                .then(() => save("dataRetention", data, "Saved."))
                .then(() => save("environmentManagement", { enabled: management }, "Saved."))
                .then(() => save("backends", backends, "Saved."));
            }}
          >
            Save
          </button>
        }
      >
        <label className="checkbox-row">
          <input
            type="checkbox"
            checked={management}
            onChange={(event) => setManagement(event.target.checked)}
          />
          <span>Manage environments (required to run Works)</span>
        </label>
        {view.backends.map((backend) => (
          <label className="checkbox-row" key={backend.id}>
            <input
              type="checkbox"
              checked={backends[backend.id]?.enabled !== false}
              onChange={(event) =>
                setBackends({ ...backends, [backend.id]: { enabled: event.target.checked } })
              }
            />
            <span>{backend.label}</span>
          </label>
        ))}
        <label className="checkbox-row">
          <input
            type="checkbox"
            checked={retention.enabled}
            onChange={(event) => setRetention({ ...retention, enabled: event.target.checked })}
          />
          <span>Archive, then delete, the workspace of a finished Work</span>
        </label>
        <label>
          <span>Archive it this many hours after the Work ends</span>
          <input
            type="number"
            min={0}
            value={Math.round(retention.archiveAfterMs / 3600000)}
            onChange={(event) =>
              setRetention({ ...retention, archiveAfterMs: Number(event.target.value) * 3600000 })
            }
          />
        </label>
        <label>
          <span>Delete it, and free the disk, this many hours after the Work ends</span>
          <input
            type="number"
            min={0}
            value={Math.round(retention.releaseAfterMs / 3600000)}
            onChange={(event) =>
              setRetention({ ...retention, releaseAfterMs: Number(event.target.value) * 3600000 })
            }
          />
        </label>
        <label className="checkbox-row">
          <input
            type="checkbox"
            checked={data.enabled}
            onChange={(event) => setData({ ...data, enabled: event.target.checked })}
          />
          <span>
            Delete old logs and traces of finished Works, and unused environment images and caches
          </span>
        </label>
        <label>
          <span>Delete them this many days after the Work ends</span>
          <input
            type="number"
            min={1}
            value={Math.round(data.afterMs / 86400000)}
            onChange={(event) =>
              setData({ ...data, afterMs: Number(event.target.value) * 86400000 })
            }
          />
        </label>
      </Panel>
      <Panel
        title="Remote machines (SSH)"
        action={
          <button
            className="button button-primary"
            disabled={busy}
            onClick={() => saveJson("sshBackends", ssh)}
          >
            Save
          </button>
        }
      >
        <p>
          Each entry names a machine Overlord can run environments on. The keys are the names of
          controller environment variables, never the secret itself.
        </p>
        <textarea rows={8} value={ssh} onChange={(event) => setSsh(event.target.value)} />
      </Panel>
      <Panel
        title="Outbound integrations"
        action={
          <button
            className="button button-primary"
            disabled={busy}
            onClick={() => saveJson("outboundIntegrations", outbound)}
          >
            Save
          </button>
        }
      >
        <p>Where Overlord publishes results (a Linear token variable, or GitHub).</p>
        <textarea rows={6} value={outbound} onChange={(event) => setOutbound(event.target.value)} />
        {problem && <Notice tone="error">{problem}</Notice>}
      </Panel>
    </>
  );
}

const changedKeys = (before: unknown, after: unknown): string[] => {
  if (!before || typeof before !== "object" || !after || typeof after !== "object")
    return before === undefined ? ["created"] : ["replaced"];
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...keys].filter(
    (key) =>
      JSON.stringify((before as Record<string, unknown>)[key]) !==
      JSON.stringify((after as Record<string, unknown>)[key]),
  );
};

/** Every change of these settings: which section, when, and which keys changed. */
export function SettingsHistory() {
  const [entries, setEntries] = useState<AuditEntry[]>();
  useEffect(() => {
    void api<{ entries: AuditEntry[] }>("/settings/audit?limit=100").then((report) =>
      setEntries(report.entries),
    );
  }, []);
  if (!entries) return null;
  return (
    <>
      <PageHeader
        title="History"
        description="Every change to the security perimeter, limits, retention and remote machines, newest first."
      />
      {entries.length ? (
        <Panel title="Changes">
          {entries.map((entry) => (
            <p key={entry.id}>
              {new Date(entry.at).toLocaleString()} · <Badge value={entry.section} /> · revision{" "}
              {entry.revision} · {changedKeys(entry.before, entry.after).join(", ")}
            </p>
          ))}
        </Panel>
      ) : (
        <Empty title="No changes yet" description="Changes made here show up in this list." />
      )}
    </>
  );
}
