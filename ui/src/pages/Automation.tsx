import { useEffect, useState } from "react";
import type { WebhookFilter, WebhookSourceConfig, ScheduleConfig } from "@overlord/core/domain";
import type { ChannelConfig, ReplyConfig } from "@overlord/core/domain";
import { api } from "../api";
import { useProviders, type Provider } from "../providers";
import { Badge, Empty, Notice, PageHeader, Panel } from "../components";

interface ProviderStatus {
  id: string;
  label: string;
  configured: boolean;
  checks: { name: string; ok: boolean; hint?: string }[];
  endpoints: { label: string; path: string }[];
  activity: { id: string; at?: string; result?: string }[];
}
interface Automation {
  revision: number;
  channels: Record<string, ChannelConfig>;
  webhooks: WebhookSourceConfig[];
  schedules: ScheduleConfig[];
  providers: ProviderStatus[];
}
type Tab = "providers" | "webhooks" | "schedules" | "channels";

const lines = (value: string) =>
  value
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
const list = (value: string) =>
  value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);

/** One filter per line: `path = value`, `path != value`, `path contains x`, `path ~ regex`, `path exists`. */
export function parseFilters(text: string): WebhookFilter[] {
  return lines(text).map((line) => {
    const exists = /^(\S+)\s+(exists|missing)$/.exec(line);
    if (exists) return { path: exists[1], exists: exists[2] === "exists" };
    const match = /^(\S+)\s+(!=|=|~|contains)\s+(.+)$/.exec(line);
    if (!match) throw new Error(`Invalid filter: ${line}`);
    const [, path, op, value] = match;
    return {
      path,
      ...(op === "=" ? { equals: value } : {}),
      ...(op === "!=" ? { notEquals: value } : {}),
      ...(op === "~" ? { matches: value } : {}),
      ...(op === "contains" ? { contains: value } : {}),
    };
  });
}
export function formatFilters(filters: WebhookFilter[]): string {
  return filters
    .map((f) =>
      f.exists !== undefined
        ? `${f.path} ${f.exists ? "exists" : "missing"}`
        : f.equals !== undefined
          ? `${f.path} = ${f.equals}`
          : f.notEquals !== undefined
            ? `${f.path} != ${f.notEquals}`
            : f.matches !== undefined
              ? `${f.path} ~ ${f.matches}`
              : `${f.path} contains ${f.contains}`,
    )
    .join("\n");
}

function ReplyFields({
  value,
  onChange,
}: {
  value?: ReplyConfig;
  onChange: (next?: ReplyConfig) => void;
}) {
  return (
    <>
      <label>
        Where to post the result
        <select
          value={value?.provider ?? ""}
          onChange={(e) =>
            onChange(
              e.target.value === "slack"
                ? { provider: "slack", channel: "" }
                : e.target.value === "github"
                  ? { provider: "github", repository: "", issue: 1 }
                  : undefined,
            )
          }
        >
          <option value="">Nowhere</option>
          <option value="slack">Slack channel</option>
          <option value="github">GitHub issue or PR</option>
        </select>
      </label>
      {value?.provider === "slack" && (
        <>
          <label>
            Channel ID (e.g. C0123456)
            <input
              required
              value={value.channel}
              onChange={(e) => onChange({ ...value, channel: e.target.value })}
            />
          </label>
          <label>
            Thread (optional, e.g. 1731900000.000100)
            <input
              value={value.thread ?? ""}
              onChange={(e) => onChange({ ...value, thread: e.target.value || undefined })}
            />
          </label>
        </>
      )}
      {value?.provider === "github" && (
        <>
          <label>
            Repository (owner/name)
            <input
              required
              value={value.repository}
              onChange={(e) => onChange({ ...value, repository: e.target.value })}
            />
          </label>
          <label>
            Issue or PR number
            <input
              type="number"
              min={1}
              required
              value={value.issue}
              onChange={(e) => onChange({ ...value, issue: Number(e.target.value) })}
            />
          </label>
        </>
      )}
    </>
  );
}

export function AutomationPage() {
  const [data, setData] = useState<Automation>();
  const [tab, setTab] = useState<Tab>("providers");
  const [error, setError] = useState("");
  const [saved, setSaved] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void api<Automation>("/automation")
      .then(setData)
      .catch((e) => setError(String(e)));
  }, []);

  async function save(
    change: Partial<Pick<Automation, "channels" | "webhooks" | "schedules">>,
    message: string,
  ) {
    if (!data) return;
    setBusy(true);
    setError("");
    setSaved("");
    try {
      const next = await api<Automation>("/automation", {
        method: "PUT",
        body: JSON.stringify({
          expectedRevision: data.revision,
          channels: data.channels,
          webhooks: data.webhooks,
          schedules: data.schedules,
          ...change,
        }),
      });
      setData(next);
      setSaved(message);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      throw e;
    } finally {
      setBusy(false);
    }
  }

  if (!data) return error ? <Notice tone="error">{error}</Notice> : null;
  return (
    <>
      <PageHeader
        eyebrow="AUTO-START"
        title="Automations"
        description="What starts a Work on its own and where the reply goes: webhooks, schedules and channels. Intake rules choose the Team that runs each one. Changes take effect immediately, with no restart."
      />
      <div className="actions-row" role="tablist">
        {(
          [
            ["providers", "Provider"],
            ["webhooks", `Webhook (${data.webhooks.length})`],
            ["schedules", `Schedules (${data.schedules.length})`],
            ["channels", "Channels"],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            role="tab"
            aria-selected={tab === id}
            className={`button ${tab === id ? "button-primary" : ""}`}
            onClick={() => {
              setTab(id);
              setSaved("");
              setError("");
            }}
          >
            {label}
          </button>
        ))}
      </div>
      {error && <Notice tone="error">{error}</Notice>}
      {saved && <Notice tone="success">{saved}</Notice>}
      {tab === "providers" && <Providers providers={data.providers} />}
      {tab === "webhooks" && (
        <Webhooks
          items={data.webhooks}
          busy={busy}
          onSave={(webhooks, message) => save({ webhooks }, message)}
        />
      )}
      {tab === "schedules" && (
        <Schedules
          items={data.schedules}
          busy={busy}
          statuses={data.providers.find((p) => p.id === "schedules")?.activity ?? []}
          onSave={(schedules, message) => save({ schedules }, message)}
        />
      )}
      {tab === "channels" && (
        <Channels
          channels={data.channels}
          busy={busy}
          onSave={(channels) => save({ channels }, "Channels saved.")}
        />
      )}
    </>
  );
}

function Providers({ providers }: { providers: ProviderStatus[] }) {
  const origin = location.origin;
  return (
    <>
      {providers.map((provider) => (
        <Panel
          key={provider.id}
          title={provider.label}
          action={<Badge value={provider.configured ? "Ready" : "Not configured"} />}
        >
          {provider.checks.map((check) => (
            <p key={check.name}>
              {check.ok ? "✓" : "✗"} <code>{check.name}</code>
              {!check.ok && check.hint ? ` — ${check.hint}` : ""}
            </p>
          ))}
          {provider.endpoints.map((endpoint) => (
            <p key={endpoint.path}>
              {endpoint.label}: <code>{origin + endpoint.path}</code>
            </p>
          ))}
          {provider.activity.map((entry) => (
            <p key={entry.id}>
              <strong>{entry.id}</strong>: {entry.result ?? "no activity"}
              {entry.at ? ` · ${new Date(entry.at).toLocaleString()}` : ""}
            </p>
          ))}
          {provider.id !== "schedules" && provider.checks.length > 0 && (
            <p className="helper">
              Secrets live in the controller's environment: here you only see whether they are
              present.
            </p>
          )}
        </Panel>
      ))}
    </>
  );
}

const blankWebhook = (): WebhookSourceConfig => ({
  id: "",
  secretEnv: "",
  signatureHeader: "x-signature-256",
  filters: [],
  template: "",
});

function Webhooks({
  items,
  busy,
  onSave,
}: {
  busy: boolean;
  items: WebhookSourceConfig[];
  onSave: (items: WebhookSourceConfig[], message: string) => Promise<void>;
}) {
  const [form, setForm] = useState<WebhookSourceConfig>(blankWebhook());
  const [filters, setFilters] = useState("");
  const [editing, setEditing] = useState(false);
  const [problem, setProblem] = useState("");
  const select = (item: WebhookSourceConfig) => {
    setForm(item);
    setFilters(formatFilters(item.filters));
    setEditing(true);
    setProblem("");
  };
  return (
    <Panel title="Signed webhooks">
      <p>
        Any service that signs the body with HMAC-SHA256 can start a Work. The secret is the name of
        a controller environment variable, never the value. URL: <code>/webhooks/&lt;id&gt;</code>.
      </p>
      <div className="actions-row">
        {items.map((item) => (
          <button className="button" key={item.id} onClick={() => select(item)}>
            {item.id}
          </button>
        ))}
        <button
          className="button"
          onClick={() => {
            setForm(blankWebhook());
            setFilters("");
            setEditing(false);
            setProblem("");
          }}
        >
          New webhook
        </button>
      </div>
      {!items.length && !editing && (
        <Empty title="No webhooks" description="Fill in the form to add one." />
      )}
      <form
        className="form-grid"
        onSubmit={(e) => {
          e.preventDefault();
          setProblem("");
          let parsed: WebhookFilter[];
          try {
            parsed = parseFilters(filters);
          } catch (error) {
            setProblem(String(error instanceof Error ? error.message : error));
            return;
          }
          const next: WebhookSourceConfig = {
            ...form,
            filters: parsed,
            events: form.events?.length ? form.events : undefined,
            eventPath: form.eventPath || undefined,
            idempotencyPath: form.idempotencyPath || undefined,
            resourcePath: form.resourcePath || undefined,
            timestampPath: form.timestampPath || undefined,
            toleranceSeconds: form.timestampPath ? form.toleranceSeconds : undefined,
          };
          void onSave(
            [...items.filter((item) => item.id !== form.id), next],
            `Webhook ${form.id} saved.`,
          )
            .then(() => setEditing(true))
            .catch(() => {});
        }}
      >
        {problem && <Notice tone="error">{problem}</Notice>}
        <label>
          Identifier (lowercase letters, digits, - and _)
          <input
            required
            disabled={editing}
            value={form.id}
            onChange={(e) => setForm({ ...form, id: e.target.value })}
          />
        </label>
        <label>
          Secret environment variable
          <input
            required
            placeholder="SENTRY_WEBHOOK_SECRET"
            value={form.secretEnv}
            onChange={(e) => setForm({ ...form, secretEnv: e.target.value })}
          />
        </label>
        <label>
          Signature header
          <input
            required
            value={form.signatureHeader}
            onChange={(e) => setForm({ ...form, signatureHeader: e.target.value })}
          />
        </label>
        <label>
          Event type path (optional, e.g. type)
          <input
            value={form.eventPath ?? ""}
            onChange={(e) => setForm({ ...form, eventPath: e.target.value })}
          />
        </label>
        <label>
          Accepted types (comma-separated, empty = all)
          <input
            value={(form.events ?? []).join(", ")}
            onChange={(e) => setForm({ ...form, events: list(e.target.value) })}
          />
        </label>
        <label>
          Filters (one per line: <code>path = value</code>, <code>!=</code>, <code>~</code> regex,{" "}
          <code>contains</code>, <code>exists</code>)
          <textarea value={filters} onChange={(e) => setFilters(e.target.value)} />
        </label>
        <label>
          Resource path (deliveries with the same value continue one Work; empty = one Work each)
          <input
            value={form.resourcePath ?? ""}
            onChange={(e) => setForm({ ...form, resourcePath: e.target.value })}
          />
        </label>
        <label>
          Task (use <code>{"{{path.in.payload}}"}</code>)
          <textarea
            required
            value={form.template}
            onChange={(e) => setForm({ ...form, template: e.target.value })}
          />
        </label>
        <label>
          Event identifier path (prevents duplicates; empty = body hash)
          <input
            value={form.idempotencyPath ?? ""}
            onChange={(e) => setForm({ ...form, idempotencyPath: e.target.value })}
          />
        </label>
        <label>
          Timestamp path (anti-replay, optional)
          <input
            value={form.timestampPath ?? ""}
            onChange={(e) => setForm({ ...form, timestampPath: e.target.value })}
          />
        </label>
        {form.timestampPath && (
          <label>
            Tolerance (seconds)
            <input
              type="number"
              min={1}
              required
              value={form.toleranceSeconds ?? 300}
              onChange={(e) => setForm({ ...form, toleranceSeconds: Number(e.target.value) })}
            />
          </label>
        )}
        <ReplyFields value={form.reply} onChange={(reply) => setForm({ ...form, reply })} />
        <div className="actions-row">
          <button className="button button-primary" disabled={busy}>
            Save webhook
          </button>
          {editing && (
            <button
              type="button"
              className="button"
              disabled={busy}
              onClick={() => {
                if (!confirm(`Delete webhook ${form.id}?`)) return;
                void onSave(
                  items.filter((item) => item.id !== form.id),
                  `Webhook ${form.id} deleted.`,
                ).then(() => {
                  setForm(blankWebhook());
                  setFilters("");
                  setEditing(false);
                });
              }}
            >
              Delete
            </button>
          )}
        </div>
      </form>
    </Panel>
  );
}

const blankSchedule = (): ScheduleConfig => ({
  id: "",
  cron: "0 9 * * 1",
  prompt: "",
  enabled: true,
});

function Schedules({
  items,
  busy,
  statuses,
  onSave,
}: {
  busy: boolean;
  items: ScheduleConfig[];
  statuses: ProviderStatus["activity"];
  onSave: (items: ScheduleConfig[], message: string) => Promise<void>;
}) {
  const [form, setForm] = useState<ScheduleConfig>(blankSchedule());
  const [editing, setEditing] = useState(false);
  return (
    <Panel title="Scheduled Works">
      <p>
        5-field cron (minute hour day month day-of-week), <strong>always in UTC</strong>. Times
        missed while the controller is off are not made up.
      </p>
      {items.map((item) => {
        const status = statuses.find((entry) => entry.id === item.id);
        return (
          <p key={item.id}>
            <button
              className="button"
              onClick={() => {
                setForm(item);
                setEditing(true);
              }}
            >
              {item.id}
            </button>{" "}
            <code>{item.cron}</code> · {status?.result ?? ""}
            {status?.at ? ` · last run ${new Date(status.at).toLocaleString()}` : ""}
          </p>
        );
      })}
      <div className="actions-row">
        <button
          className="button"
          onClick={() => {
            setForm(blankSchedule());
            setEditing(false);
          }}
        >
          New schedule
        </button>
      </div>
      {!items.length && !editing && (
        <Empty title="No schedules" description="Fill in the form to add one." />
      )}
      <form
        className="form-grid"
        onSubmit={(e) => {
          e.preventDefault();
          void onSave(
            [...items.filter((item) => item.id !== form.id), form],
            `Schedule ${form.id} saved.`,
          )
            .then(() => setEditing(true))
            .catch(() => {});
        }}
      >
        <label>
          Identifier
          <input
            required
            disabled={editing}
            value={form.id}
            onChange={(e) => setForm({ ...form, id: e.target.value })}
          />
        </label>
        <label>
          Cron (UTC)
          <input
            required
            value={form.cron}
            onChange={(e) => setForm({ ...form, cron: e.target.value })}
          />
        </label>
        <label>
          Task
          <textarea
            required
            value={form.prompt}
            onChange={(e) => setForm({ ...form, prompt: e.target.value })}
          />
        </label>
        <label>
          Reference repositories (one per line, https URL)
          <textarea
            value={(form.repositoryHints ?? []).join("\n")}
            onChange={(e) =>
              setForm({
                ...form,
                repositoryHints: lines(e.target.value).length ? lines(e.target.value) : undefined,
              })
            }
          />
        </label>
        <ReplyFields value={form.reply} onChange={(reply) => setForm({ ...form, reply })} />
        <label>
          <input
            type="checkbox"
            checked={form.enabled}
            onChange={(e) => setForm({ ...form, enabled: e.target.checked })}
          />{" "}
          Enabled
        </label>
        <div className="actions-row">
          <button className="button button-primary" disabled={busy}>
            Save schedule
          </button>
          {editing && (
            <button
              type="button"
              className="button"
              disabled={busy}
              onClick={() => {
                if (!confirm(`Delete schedule ${form.id}?`)) return;
                void onSave(
                  items.filter((item) => item.id !== form.id),
                  `Schedule ${form.id} deleted.`,
                ).then(() => {
                  setForm(blankSchedule());
                  setEditing(false);
                });
              }}
            >
              Delete
            </button>
          )}
        </div>
      </form>
    </Panel>
  );
}

const blankChannel = (): ChannelConfig => ({
  allowedUsers: [],
  reply: true,
});

function Channels({
  channels,
  busy,
  onSave,
}: {
  busy: boolean;
  channels: Automation["channels"];
  onSave: (channels: Automation["channels"]) => Promise<void>;
}) {
  const [state, setState] = useState(channels);
  const providers = useProviders();
  const set = (name: string, channel: ChannelConfig | undefined) => {
    const next = { ...state };
    if (channel) next[name] = channel;
    else delete next[name];
    setState(next);
  };
  const block = (
    name: string,
    { title, usersLabel, replyWhere, repositories }: NonNullable<Provider["channel"]>,
  ) => {
    const channel = state[name];
    return (
      <Panel key={name} title={title}>
        <label>
          <input
            type="checkbox"
            checked={!!channel}
            onChange={(e) => set(name, e.target.checked ? blankChannel() : undefined)}
          />{" "}
          Enable
        </label>
        {channel && (
          <div className="form-grid">
            <label>
              {usersLabel} (one per line; empty = nobody can start Works)
              <textarea
                value={channel.allowedUsers.join("\n")}
                onChange={(e) => set(name, { ...channel, allowedUsers: lines(e.target.value) })}
              />
            </label>
            {repositories && (
              <label>
                Allowed repositories (one per line, empty = all)
                <textarea
                  value={(channel.allowedRepositories ?? []).join("\n")}
                  onChange={(e) =>
                    set(name, {
                      ...channel,
                      allowedRepositories: lines(e.target.value).length
                        ? lines(e.target.value)
                        : undefined,
                    })
                  }
                />
              </label>
            )}
            <label>
              <input
                type="checkbox"
                checked={channel.reply !== false}
                onChange={(e) => set(name, { ...channel, reply: e.target.checked })}
              />{" "}
              Reply where the request started ({replyWhere})
            </label>
          </div>
        )}
      </Panel>
    );
  };
  return (
    <>
      {providers.map(({ id, channel }) => channel && block(id, channel))}
      <button
        className="button button-primary"
        disabled={busy}
        onClick={() => void onSave(state).catch(() => {})}
      >
        Save channels
      </button>
    </>
  );
}
