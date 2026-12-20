import { useEffect, useState } from "react";
import type {
  EnvironmentBlueprint,
  EnvironmentDefinition,
  OrchestrationConfig,
} from "@overlord/core/domain";
import { api, needsBlueprint, type BackendInfo } from "../api";
import { Notice, Panel } from "../components";
import { SpawnCheckPanel } from "./SpawnCheck";
const blankBlueprint = (): EnvironmentBlueprint => ({
  base: "overlord-default:codex-node24",
  initialize: [],
  setup: [],
  verify: [],
  timeoutMs: 600000,
  env: {},
  cache: true,
});
const lines = (value: string) => value.split("\n").filter((line) => line.trim());
export function EnvironmentDefinitions() {
  const [config, setConfig] = useState<OrchestrationConfig & { revision: number }>();
  const [form, setForm] = useState<EnvironmentDefinition>({
    id: "",
    version: 1,
    backend: "docker",
    capabilities: ["exec"],
    configuration: { user: "1000:1000" },
    blueprint: blankBlueprint(),
    network: "egress",
  });
  const [backends, setBackends] = useState<BackendInfo[]>([]);
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function refresh() {
    setConfig(
      (
        await api<{ configuration: OrchestrationConfig & { revision: number } }>(
          "/orchestration/configuration",
        )
      ).configuration,
    );
  }
  useEffect(() => {
    void refresh().catch((e) => setError(String(e)));
    void api<BackendInfo[]>("/backends")
      .then(setBackends)
      .catch((e) => setError(String(e)));
  }, []);
  const blueprint = form.blueprint ?? blankBlueprint();
  const usesBlueprint = needsBlueprint(backends, form.backend);
  const setBlueprint = (change: Partial<EnvironmentBlueprint>) =>
    setForm({ ...form, blueprint: { ...blueprint, ...change } });
  return (
    <Panel title="Ambienti disponibili per nuovi lavori">
      <p>
        Ambiente definisce toolchain (immagine), setup e verifica insieme. Durata e riuso si
        configurano nella regola. Backend SSH devono essere registrati da amministratore.
      </p>
      {error && <Notice tone="error">{error}</Notice>}
      {editing &&
        usesBlueprint &&
        Object.keys(form.configuration).some((key) => key !== "user") && (
          <Notice tone="error">
            Questo ambiente usa impostazioni vecchie (
            {Object.keys(form.configuration)
              .filter((key) => key !== "user")
              .join(", ")}
            ) e i lavori che lo usano falliscono. Controlla il blueprint e premi «Salva ambiente»:
            le impostazioni vecchie vengono rimosse. Poi apri il lavoro fallito e premi «Riprova
            richiesta»: userà l'ambiente aggiornato.
          </Notice>
        )}
      <div className="actions-row">
        {config?.environments.map((env) => (
          <button
            className="button"
            key={env.id}
            onClick={() => {
              setForm(env);
              setEditing(true);
            }}
          >
            {env.id} · {env.backend}
          </button>
        ))}
        <button
          className="button"
          onClick={() => {
            setEditing(false);
            setForm({
              id: "",
              version: 1,
              backend: "docker",
              capabilities: ["exec"],
              configuration: { user: "1000:1000" },
              blueprint: blankBlueprint(),
              network: "egress",
            });
          }}
        >
          Nuovo ambiente
        </button>
      </div>
      <form
        className="form-grid"
        onSubmit={(e) => {
          e.preventDefault();
          setBusy(true);
          setError("");
          void api(`/definitions/environments/${encodeURIComponent(form.id)}`, {
            method: "PUT",
            // Docker environments are defined by the blueprint alone; legacy keys are dropped.
            body: JSON.stringify({
              expectedRevision: config?.revision,
              definition: usesBlueprint
                ? {
                    ...form,
                    configuration: form.configuration.user ? { user: form.configuration.user } : {},
                    blueprint,
                  }
                : form,
            }),
          })
            .then(refresh)
            .catch((e) => setError(String(e)))
            .finally(() => setBusy(false));
        }}
      >
        <label>
          Nome identificativo
          <input
            required
            disabled={editing}
            value={form.id}
            onChange={(e) => setForm({ ...form, id: e.target.value })}
          />
        </label>
        <label>
          Immagine di base
          <input
            required
            value={blueprint.base}
            onChange={(e) => setBlueprint({ base: e.target.value })}
          />
        </label>
        <p className="helper">
          Deve contenere git, gh, node e la CLI dell'agente. Predefinita: preparata da Compose.
        </p>
        <label>
          Installazione (una riga per comando, eseguita solo in build)
          <textarea
            value={blueprint.initialize.join("\n")}
            onChange={(e) => setBlueprint({ initialize: lines(e.target.value) })}
          />
        </label>
        <label>
          Setup per repository (una volta per checkout)
          <textarea
            value={blueprint.setup.join("\n")}
            onChange={(e) => setBlueprint({ setup: lines(e.target.value) })}
          />
        </label>
        <label>
          Verifica (eseguita da Overlord, es. test e lint)
          <textarea
            value={blueprint.verify.join("\n")}
            onChange={(e) => setBlueprint({ verify: lines(e.target.value) })}
          />
        </label>
        <label>
          <input
            type="checkbox"
            checked={blueprint.cache}
            onChange={(e) => setBlueprint({ cache: e.target.checked })}
          />{" "}
          Cache pacchetti condivisa
        </label>
        <button className="button button-primary" disabled={busy || !config || !backends.length}>
          Salva ambiente
        </button>
      </form>
      {editing && usesBlueprint && <SpawnCheckPanel environmentId={form.id} />}
    </Panel>
  );
}
