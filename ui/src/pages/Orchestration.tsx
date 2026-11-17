import { useEffect, useState } from "react";
import type {
  Binding,
  InboundEventRecord,
  EnvironmentRecord,
  OrchestrationConfig,
  PersistentScope,
  Work,
  WorkspaceInstance,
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
interface Inventory {
  workId: string;
  workspace: WorkspaceInstance;
  retention: { archive: boolean; reason: string };
}
const path = (value: string) => encodeURIComponent(value);
const retentionReasons: Record<string, string> = {
  "Workspace already archived":
    "File già archiviati. Verranno ripristinati se lavoro viene riaperto ed eseguito.",
  "Work open or closure time unavailable":
    "Lavoro ancora aperto oppure data di chiusura non disponibile. Archiviazione automatica non prevista.",
  "Live compute still references workspace":
    "Ambiente ancora presente. Arrestalo prima di archiviare file.",
  "Closed Work exceeded configured workspace retention":
    "Tempo di conservazione trascorso: file pronti per archiviazione.",
  "Within retention period": "File ancora nel periodo di conservazione previsto.",
};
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

export function OrchestrationPage() {
  const [catalog, setCatalog] = useState<Envelope>();
  const [works, setWorks] = useState<Work[]>([]);
  const [environments, setEnvironments] = useState<EnvironmentRecord[]>([]);
  const [scopes, setScopes] = useState<PersistentScope[]>([]);
  const [workspaces, setWorkspaces] = useState<Inventory[]>([]);
  const [tab, setTab] = useState("bindings");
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
    const [compute, owners, inventory] = await Promise.all([
      optional<EnvironmentRecord>("/orchestration/environments"),
      optional<PersistentScope>("/orchestration/scopes"),
      optional<Inventory>("/orchestration/workspaces"),
    ]);
    setEnvironments(compute);
    setScopes(owners);
    setWorkspaces(inventory);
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
      setMessage("Operazione completata.");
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
        eyebrow="AUTOMAZIONE"
        title="Regole"
        description="Unico punto per avvii automatici Linear. Ogni regola sceglie quando partire, agente, file e ambiente. Avvii manuali in Lavori usano stesso motore."
        action={
          <button className="button" disabled={busy || loading} onClick={() => void run(refresh)}>
            Aggiorna
          </button>
        }
      />
      {error && <Notice tone="error">{error}</Notice>}
      {message && <Notice tone="success">{message}</Notice>}
      {loading ? (
        <Notice>Caricamento orchestrazione…</Notice>
      ) : !catalog ? (
        <Empty
          title="Configurazione non disponibile"
          description="Per uso quotidiano apri Lavori o Agenti. Questa sezione richiede configurazione amministrativa di orchestration.json."
        />
      ) : (
        <>
          <div className="actions-row page-tabs" role="tablist" aria-label="Regole e ambienti">
            {[
              ["bindings", "Regole di assegnazione"],
              ["compute", "Ambienti"],
              ["retention", "File e archivi"],
            ].map(([id, label]) => (
              <button
                key={id}
                role="tab"
                aria-selected={tab === id}
                className={`button ${tab === id ? "button-primary" : ""}`}
                onClick={() => setTab(id)}
              >
                {label}
              </button>
            ))}
          </div>
          {tab === "bindings" && unassigned.length > 0 && (
            <Panel title="Richieste senza regola">
              <p>Nessun agente è partito. Correggi regola, poi rielabora richiesta.</p>
              {unassigned.map((record) => (
                <article className="orchestration-card" key={record.event.id}>
                  <strong>{record.event.resource.display ?? record.event.resource.id}</strong>
                  <p>
                    {record.reason === "No configured binding matches resource"
                      ? "Nessuna regola attiva corrisponde a questa richiesta."
                      : record.reason === "Ambiguous bindings at equal specificity and priority"
                        ? "Più regole hanno stesso ambito e priorità: rendi scelta univoca."
                        : record.reason}
                  </p>
                  <button
                    className="button"
                    disabled={busy}
                    onClick={() =>
                      void run(() => post(`/routing/events/${path(record.event.id)}/retry`))
                    }
                  >
                    Rielabora dopo correzione
                  </button>
                </article>
              ))}
            </Panel>
          )}
          {tab === "bindings" && (
            <Panel
              title="Regole di assegnazione"
              action={
                <button
                  className="button"
                  disabled={!catalog.editable || busy}
                  onClick={() => edit()}
                >
                  Nuova regola
                </button>
              }
            >
              <Notice>
                Ogni regola collega ingresso, agente, workspace e ambiente. Modifiche valgono per
                nuovi lavori. Crea o modifica agenti in <a href="/app/agents">Agenti</a>; repository
                sono disponibili dal catalogo GitHub; ambienti nella scheda Ambienti.
              </Notice>
              {new URLSearchParams(location.search).get("agent") && (
                <Notice>
                  Filtro agente: {agentLabel(new URLSearchParams(location.search).get("agent")!)}.{" "}
                  <a href="/app/orchestration">Mostra tutte le regole</a>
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
                          ? "Menzione in progetto Linear"
                          : binding.match.attributes?.trigger === "linear.issue"
                            ? "Issue assegnata al bot Linear"
                            : binding.id}
                      </strong>
                      <Badge value={binding.enabled ? "enabled" : "disabled"} />
                      <span>
                        {binding.match.project
                          ? `Progetto ${binding.match.project}`
                          : binding.match.team
                            ? `Team ${binding.match.team}`
                            : "Tutti gli eventi di questo ingresso"}{" "}
                        · priorità {binding.priority}
                      </span>
                      <button
                        className="button"
                        disabled={!catalog.editable || busy}
                        onClick={() => edit(binding)}
                      >
                        Modifica
                      </button>
                    </div>
                    <p>
                      Agente <strong>{agentLabel(binding.agentId)}</strong> · workspace{" "}
                      <strong>{binding.workspaceId}</strong> · ambiente{" "}
                      <strong>{binding.environmentId}</strong>
                    </p>
                    {catalog.configuration.agents.find((agent) => agent.id === binding.agentId)
                      ?.enabled === false && (
                      <p className="helper">
                        Agente disattivato: questa regola non avvia nuovi lavori finché non lo
                        riattivi in Agenti.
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
                    Nome della regola (ID)
                    <input
                      required
                      disabled={editing}
                      value={form.id}
                      onChange={(event) => setForm({ ...form, id: event.target.value })}
                    />
                  </label>
                  {(
                    [
                      ["integrationId", "integrations", "Ingresso delle richieste"],
                      ["agentId", "agents", "Agente"],
                      ["workspaceId", "workspaces", "Workspace"],
                      ["environmentId", "environments", "Ambiente"],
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
                                    ? "Workspace locale · " + entry.id
                                    : entry.id}
                              {collection === "agents" &&
                              catalog.configuration.agents.find((agent) => agent.id === entry.id)
                                ?.enabled === false
                                ? " (disattivato)"
                                : ""}
                            </option>
                          ))}
                      </select>
                    </label>
                  ))}
                  <label>
                    Repository di riferimento · facoltativi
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
                    Workspace gestisce file e isolamento. Questi riferimenti guidano agente:
                    repository possono essere cercati e aggiunti durante lavoro, anche più di uno.
                  </p>
                  <label>
                    Quando avviare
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
                      <option value="">Ogni richiesta compatibile</option>
                      <option value="linear.issue">Issue assegnata al bot Linear</option>
                      <option value="linear.project-comment">
                        Menzione nei commenti di progetto Linear
                      </option>
                    </select>
                  </label>
                  <p className="helper">
                    Issue: parte quando bot viene delegato su issue. Menzione: parte da commento di
                    progetto che cita bot. Ogni richiesta: entrambi tipi. Ingresso identifica
                    organizzazione connessa in Integrazioni.
                  </p>
                  <p className="helper">
                    Obiettivo viene dalla richiesta e dalle istruzioni dell’agente. PR e
                    aggiornamenti Linear vengono completati tramite tool durante lavoro.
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
                    Pubblica risposta anche su Linear
                  </label>
                  <p className="helper">
                    Ambito più specifico prevale. A parità di ambito, priorità più alta; parità
                    completa blocca avvio e richiede correzione. Modifiche valgono per nuovi lavori.
                    Richieste successive riprendono impostazioni iniziali.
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
                        {field === "project" ? "Progetto Linear" : "Team Linear"} · facoltativo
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
                            <option value="">Qualsiasi</option>
                            {selected && !options.some((option) => option.id === selected) && (
                              <option value={selected}>{selected} · fuori catalogo</option>
                            )}
                            {options.map((option) => (
                              <option key={option.id} value={option.id}>
                                {option.name}
                              </option>
                            ))}
                          </select>
                        ) : (
                          <input
                            placeholder="ID Linear oppure vuoto per tutti"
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
                    Progetto e team limitano eventi a cui applicare regola. Vuoti: vale per tutto
                    l’ingresso selezionato. ID progetto Linear non è nome del repository.
                  </p>
                  <label>
                    Priorità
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
                    Come riusare ambiente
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
                    Spegni dopo inattività (minuti)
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
                    Durata massima ambiente (ore)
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
                    Entrambi i limiti devono essere maggiori di zero. Allo scadere ambiente viene
                    spento, ma file vengono conservati. Ambienti persistenti hanno durata massima di
                    720 ore (30 giorni).
                  </p>
                  {form.policies.environmentLifecycle.persistent &&
                    (
                      [
                        ["key", "Nome della riserva persistente"],
                        ["principalId", "Identità del responsabile"],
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
                    Attivo
                  </label>
                  <div className="actions-row">
                    <button className="button button-primary" disabled={busy}>
                      Salva
                    </button>
                    <button type="button" className="button" onClick={() => setForm(undefined)}>
                      Chiudi editor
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
                        Elimina regola
                      </button>
                    )}
                  </div>
                </form>
              )}
            </Panel>
          )}
          {tab === "compute" && (
            <>
              <EnvironmentDefinitions />
              <Panel
                title="Ambienti in esecuzione"
                action={
                  <button
                    className="button"
                    disabled={busy}
                    onClick={() => void run(() => post("/orchestration/reconcile"))}
                  >
                    Verifica stato e scadenze
                  </button>
                }
              >
                {!environments.length && (
                  <Empty
                    title="Nessun ambiente"
                    description="Ambienti vengono creati quando richieste vengono eseguite. "
                  />
                )}
                {environments.map((record) => (
                  <div className="orchestration-card" key={record.instance.id}>
                    <div className="actions-row">
                      <strong>{record.instance.backend}</strong>
                      <Badge value={record.instance.state} />
                    </div>
                    <p>
                      Lavoro{" "}
                      {works.find((work) => work.id === record.workId)?.resource.display ??
                        record.workId}
                    </p>
                    <p>Scadenza {new Date(record.instance.expiresAt).toLocaleString("it-IT")}</p>
                    <details>
                      <summary>Identificativi tecnici</summary>
                      <p>
                        ID ambiente: <code>{record.instance.id}</code>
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
                        Arresta ambiente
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
                          Forza arresto esecuzione
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </Panel>
              <Panel title="Riserve di ambienti persistenti">
                <Notice>
                  Una riserva appartiene a singolo lavoro e responsabile. Puoi liberarla solo dopo
                  aver chiuso lavoro e arrestato tutti i suoi ambienti.
                </Notice>
                {!scopes.length && (
                  <Empty
                    title="Nessuna riserva persistente"
                    description="Le riserve compaiono quando esegui lavoro con regola Persistente e riservato."
                  />
                )}
                {scopes.map((scope) => (
                  <div
                    className="orchestration-card"
                    key={`${scope.tenantId}:${scope.principalId}:${scope.key}`}
                  >
                    <strong>{scope.key}</strong>
                    <p>
                      Integrazione {scope.tenantId} · responsabile {scope.principalId} · lavoro{" "}
                      {scope.workId}
                    </p>
                    <button
                      className="button"
                      disabled={busy}
                      onClick={() => void run(() => post("/orchestration/scopes/release", scope))}
                    >
                      Libera riserva
                    </button>
                  </div>
                ))}
              </Panel>
            </>
          )}
          {tab === "retention" && (
            <Panel title="File conservati e archivi">
              <Notice>
                Archiviazione conserva repository e modifiche, senza cancellarli né liberare spazio.
                File vengono ripristinati alla prossima esecuzione. Archiviazione automatica{" "}
                {catalog.configuration.workspaceRetention.enabled ? "attiva" : "disattivata"}.
              </Notice>
              {!workspaces.length && (
                <Empty
                  title="Nessun file di lavori v2"
                  description="File vengono creati alla prima esecuzione. Possono contenere zero, uno o più repository."
                />
              )}
              {workspaces.map((item) => (
                <div className="orchestration-card" key={item.workId}>
                  <strong>Work {item.workId}</strong>
                  <p>
                    <code>{item.workspace.artifactRef ?? item.workspace.location}</code>
                  </p>
                  <p>{retentionReasons[item.retention.reason] ?? item.retention.reason}</p>
                  <Badge value={item.workspace.state ?? "ready"} />
                  <button
                    className="button"
                    disabled={
                      busy ||
                      !catalog.configuration.workspaceRetention.enabled ||
                      item.workspace.state === "archived" ||
                      environments.some(
                        (record) =>
                          record.workId === item.workId && record.instance.state !== "terminated",
                      ) ||
                      !works.some(
                        (work) =>
                          work.id === item.workId &&
                          ["completed", "canceled"].includes(work.status),
                      )
                    }
                    onClick={() =>
                      void run(() => post(`/orchestration/works/${path(item.workId)}/archive`))
                    }
                  >
                    Archivia ora
                  </button>
                </div>
              ))}
            </Panel>
          )}
        </>
      )}
    </>
  );
}
