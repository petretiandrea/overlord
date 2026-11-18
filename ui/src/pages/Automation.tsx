import { useEffect, useState } from "react";
import type { WebhookFilter, WebhookSourceConfig, ScheduleConfig } from "@overlord/core/domain";
import type { ChannelConfig, OrchestrationConfig, ReplyConfig } from "@overlord/core/domain";
import { api, type AgentDefinition } from "../api";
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
  channels: { github?: ChannelConfig; slack?: ChannelConfig };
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
    if (!match) throw new Error(`Filtro non valido: ${line}`);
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
        Dove pubblicare il risultato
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
          <option value="">Da nessuna parte</option>
          <option value="slack">Canale Slack</option>
          <option value="github">Issue o PR GitHub</option>
        </select>
      </label>
      {value?.provider === "slack" && (
        <>
          <label>
            ID canale (es. C0123456)
            <input
              required
              value={value.channel}
              onChange={(e) => onChange({ ...value, channel: e.target.value })}
            />
          </label>
          <label>
            Thread (opzionale, es. 1731900000.000100)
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
            Repository (owner/nome)
            <input
              required
              value={value.repository}
              onChange={(e) => onChange({ ...value, repository: e.target.value })}
            />
          </label>
          <label>
            Numero issue o PR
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
  const [agents, setAgents] = useState<AgentDefinition[]>([]);
  const [environments, setEnvironments] = useState<string[]>([]);
  const [tab, setTab] = useState<Tab>("providers");
  const [error, setError] = useState("");
  const [saved, setSaved] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void Promise.all([
      api<Automation>("/automation"),
      api<AgentDefinition[]>("/agents"),
      api<{ configuration: OrchestrationConfig }>("/orchestration/configuration"),
    ])
      .then(([automation, found, config]) => {
        setData(automation);
        setAgents(found.filter((agent) => agent.enabled));
        setEnvironments(config.configuration.environments.map((env) => env.id));
      })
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
        eyebrow="Avvio automatico"
        title="Automazioni"
        description="Cosa avvia un lavoro e dove torna la risposta: provider collegati, webhook, pianificazioni e canali. Le modifiche valgono subito, senza riavvio."
      />
      <div className="actions-row" role="tablist">
        {(
          [
            ["providers", "Provider"],
            ["webhooks", `Webhook (${data.webhooks.length})`],
            ["schedules", `Pianificazioni (${data.schedules.length})`],
            ["channels", "Canali"],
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
          agents={agents}
          environments={environments}
          busy={busy}
          onSave={(webhooks, message) => save({ webhooks }, message)}
        />
      )}
      {tab === "schedules" && (
        <Schedules
          items={data.schedules}
          agents={agents}
          environments={environments}
          busy={busy}
          statuses={data.providers.find((p) => p.id === "schedules")?.activity ?? []}
          onSave={(schedules, message) => save({ schedules }, message)}
        />
      )}
      {tab === "channels" && (
        <Channels
          channels={data.channels}
          agents={agents}
          environments={environments}
          busy={busy}
          onSave={(channels) => save({ channels }, "Canali salvati.")}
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
          action={<Badge value={provider.configured ? "pronto" : "da configurare"} />}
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
              <strong>{entry.id}</strong>: {entry.result ?? "nessuna attività"}
              {entry.at ? ` · ${new Date(entry.at).toLocaleString()}` : ""}
            </p>
          ))}
          {provider.id !== "schedules" && provider.checks.length > 0 && (
            <p className="helper">
              I segreti stanno nell'ambiente del controller: qui si vede solo se sono presenti.
            </p>
          )}
        </Panel>
      ))}
    </>
  );
}

interface Pickers {
  agents: AgentDefinition[];
  environments: string[];
  busy: boolean;
}

function Pickers({
  agentId,
  environmentId,
  agents,
  environments,
  onChange,
}: {
  agentId: string;
  environmentId: string;
  agents: AgentDefinition[];
  environments: string[];
  onChange: (change: { agentId?: string; environmentId?: string }) => void;
}) {
  return (
    <>
      <label>
        Agente
        <select required value={agentId} onChange={(e) => onChange({ agentId: e.target.value })}>
          <option value="">Scegli…</option>
          {agents.map((agent) => (
            <option key={agent.id} value={agent.id}>
              {agent.name}
            </option>
          ))}
        </select>
      </label>
      <label>
        Ambiente
        <select
          required
          value={environmentId}
          onChange={(e) => onChange({ environmentId: e.target.value })}
        >
          <option value="">Scegli…</option>
          {environments.map((id) => (
            <option key={id} value={id}>
              {id}
            </option>
          ))}
        </select>
      </label>
    </>
  );
}

const blankWebhook = (): WebhookSourceConfig => ({
  id: "",
  secretEnv: "",
  signatureHeader: "x-signature-256",
  filters: [],
  template: "",
  agentId: "",
  environmentId: "",
});

function Webhooks({
  items,
  agents,
  environments,
  busy,
  onSave,
}: Pickers & {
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
    <Panel title="Webhook firmati">
      <p>
        Qualunque servizio che firma il corpo con HMAC-SHA256 può avviare un lavoro. Il segreto è il
        nome di una variabile d'ambiente del controller, mai il valore. URL:{" "}
        <code>/webhooks/&lt;id&gt;</code>.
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
          Nuovo webhook
        </button>
      </div>
      {!items.length && !editing && (
        <Empty title="Nessun webhook" description="Compila il modulo per aggiungerne uno." />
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
            timestampPath: form.timestampPath || undefined,
            toleranceSeconds: form.timestampPath ? form.toleranceSeconds : undefined,
          };
          void onSave(
            [...items.filter((item) => item.id !== form.id), next],
            `Webhook ${form.id} salvato.`,
          )
            .then(() => setEditing(true))
            .catch(() => {});
        }}
      >
        {problem && <Notice tone="error">{problem}</Notice>}
        <label>
          Identificativo (minuscole, cifre, - e _)
          <input
            required
            disabled={editing}
            value={form.id}
            onChange={(e) => setForm({ ...form, id: e.target.value })}
          />
        </label>
        <label>
          Variabile d'ambiente del segreto
          <input
            required
            placeholder="SENTRY_WEBHOOK_SECRET"
            value={form.secretEnv}
            onChange={(e) => setForm({ ...form, secretEnv: e.target.value })}
          />
        </label>
        <label>
          Header della firma
          <input
            required
            value={form.signatureHeader}
            onChange={(e) => setForm({ ...form, signatureHeader: e.target.value })}
          />
        </label>
        <label>
          Percorso del tipo di evento (opzionale, es. type)
          <input
            value={form.eventPath ?? ""}
            onChange={(e) => setForm({ ...form, eventPath: e.target.value })}
          />
        </label>
        <label>
          Tipi accettati (separati da virgola, vuoto = tutti)
          <input
            value={(form.events ?? []).join(", ")}
            onChange={(e) => setForm({ ...form, events: list(e.target.value) })}
          />
        </label>
        <label>
          Filtri (uno per riga: <code>percorso = valore</code>, <code>!=</code>, <code>~</code>{" "}
          regex, <code>contains</code>, <code>exists</code>)
          <textarea value={filters} onChange={(e) => setFilters(e.target.value)} />
        </label>
        <label>
          Compito (usa <code>{"{{percorso.nel.payload}}"}</code>)
          <textarea
            required
            value={form.template}
            onChange={(e) => setForm({ ...form, template: e.target.value })}
          />
        </label>
        <label>
          Percorso dell'identificativo evento (evita doppioni; vuoto = hash del corpo)
          <input
            value={form.idempotencyPath ?? ""}
            onChange={(e) => setForm({ ...form, idempotencyPath: e.target.value })}
          />
        </label>
        <label>
          Percorso del timestamp (anti-replay, opzionale)
          <input
            value={form.timestampPath ?? ""}
            onChange={(e) => setForm({ ...form, timestampPath: e.target.value })}
          />
        </label>
        {form.timestampPath && (
          <label>
            Tolleranza (secondi)
            <input
              type="number"
              min={1}
              required
              value={form.toleranceSeconds ?? 300}
              onChange={(e) => setForm({ ...form, toleranceSeconds: Number(e.target.value) })}
            />
          </label>
        )}
        <Pickers
          agentId={form.agentId}
          environmentId={form.environmentId}
          agents={agents}
          environments={environments}
          onChange={(change) => setForm({ ...form, ...change })}
        />
        <ReplyFields value={form.reply} onChange={(reply) => setForm({ ...form, reply })} />
        <div className="actions-row">
          <button className="button button-primary" disabled={busy}>
            Salva webhook
          </button>
          {editing && (
            <button
              type="button"
              className="button"
              disabled={busy}
              onClick={() => {
                if (!confirm(`Eliminare il webhook ${form.id}?`)) return;
                void onSave(
                  items.filter((item) => item.id !== form.id),
                  `Webhook ${form.id} eliminato.`,
                ).then(() => {
                  setForm(blankWebhook());
                  setFilters("");
                  setEditing(false);
                });
              }}
            >
              Elimina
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
  agentId: "",
  environmentId: "",
});

function Schedules({
  items,
  agents,
  environments,
  busy,
  statuses,
  onSave,
}: Pickers & {
  items: ScheduleConfig[];
  statuses: ProviderStatus["activity"];
  onSave: (items: ScheduleConfig[], message: string) => Promise<void>;
}) {
  const [form, setForm] = useState<ScheduleConfig>(blankSchedule());
  const [editing, setEditing] = useState(false);
  return (
    <Panel title="Lavori pianificati">
      <p>
        Cron a 5 campi (minuto ora giorno mese giorno-settimana), <strong>sempre in UTC</strong>.
        Gli orari persi mentre il controller è spento non vengono recuperati.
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
            {status?.at ? ` · ultimo avvio ${new Date(status.at).toLocaleString()}` : ""}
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
          Nuova pianificazione
        </button>
      </div>
      {!items.length && !editing && (
        <Empty
          title="Nessuna pianificazione"
          description="Compila il modulo per aggiungerne una."
        />
      )}
      <form
        className="form-grid"
        onSubmit={(e) => {
          e.preventDefault();
          void onSave(
            [...items.filter((item) => item.id !== form.id), form],
            `Pianificazione ${form.id} salvata.`,
          )
            .then(() => setEditing(true))
            .catch(() => {});
        }}
      >
        <label>
          Identificativo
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
          Compito
          <textarea
            required
            value={form.prompt}
            onChange={(e) => setForm({ ...form, prompt: e.target.value })}
          />
        </label>
        <label>
          Repository di riferimento (uno per riga, URL https)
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
        <Pickers
          agentId={form.agentId}
          environmentId={form.environmentId}
          agents={agents}
          environments={environments}
          onChange={(change) => setForm({ ...form, ...change })}
        />
        <ReplyFields value={form.reply} onChange={(reply) => setForm({ ...form, reply })} />
        <label>
          <input
            type="checkbox"
            checked={form.enabled}
            onChange={(e) => setForm({ ...form, enabled: e.target.checked })}
          />{" "}
          Attiva
        </label>
        <div className="actions-row">
          <button className="button button-primary" disabled={busy}>
            Salva pianificazione
          </button>
          {editing && (
            <button
              type="button"
              className="button"
              disabled={busy}
              onClick={() => {
                if (!confirm(`Eliminare la pianificazione ${form.id}?`)) return;
                void onSave(
                  items.filter((item) => item.id !== form.id),
                  `Pianificazione ${form.id} eliminata.`,
                ).then(() => {
                  setForm(blankSchedule());
                  setEditing(false);
                });
              }}
            >
              Elimina
            </button>
          )}
        </div>
      </form>
    </Panel>
  );
}

const blankChannel = (): ChannelConfig => ({
  agentId: "",
  environmentId: "",
  allowedUsers: [],
  reply: true,
});

function Channels({
  channels,
  agents,
  environments,
  busy,
  onSave,
}: Pickers & {
  channels: Automation["channels"];
  onSave: (channels: Automation["channels"]) => Promise<void>;
}) {
  const [state, setState] = useState(channels);
  const set = (name: "github" | "slack", channel: ChannelConfig | undefined) =>
    setState({ ...state, [name]: channel });
  const block = (name: "github" | "slack", title: string, users: string) => {
    const channel = state[name];
    return (
      <Panel title={title}>
        <label>
          <input
            type="checkbox"
            checked={!!channel}
            onChange={(e) => set(name, e.target.checked ? blankChannel() : undefined)}
          />{" "}
          Abilita
        </label>
        {channel && (
          <div className="form-grid">
            <Pickers
              agentId={channel.agentId}
              environmentId={channel.environmentId}
              agents={agents}
              environments={environments}
              onChange={(change) => set(name, { ...channel, ...change })}
            />
            <label>
              {users} (uno per riga; vuoto = nessuno può avviare lavori)
              <textarea
                value={channel.allowedUsers.join("\n")}
                onChange={(e) => set(name, { ...channel, allowedUsers: lines(e.target.value) })}
              />
            </label>
            {name === "github" && (
              <label>
                Repository consentiti (uno per riga, vuoto = tutti)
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
              Rispondi dove è partita la richiesta (
              {name === "slack" ? "thread" : "commento sull'issue"})
            </label>
          </div>
        )}
      </Panel>
    );
  };
  return (
    <>
      {block("slack", "Slack (menzione al bot)", "ID utente Slack consentiti")}
      {block(
        "github",
        "GitHub (commento /overlord o etichetta overlord)",
        "Login GitHub consentiti",
      )}
      <button
        className="button button-primary"
        disabled={busy}
        onClick={() => void onSave(state).catch(() => {})}
      >
        Salva canali
      </button>
    </>
  );
}
