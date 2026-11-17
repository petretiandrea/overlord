import { useEffect, useState } from "react";
import type { EnvironmentDefinition, OrchestrationConfig } from "@overlord/core/domain";
import { api } from "../api";
import { Notice, Panel } from "../components";
export function EnvironmentDefinitions() {
  const [config, setConfig] = useState<OrchestrationConfig & { revision: number }>();
  const [form, setForm] = useState<EnvironmentDefinition>({
    id: "",
    version: 1,
    backend: "docker",
    capabilities: ["exec"],
    configuration: { image: "overlord-default:codex-node24", user: "1000:1000" },
    network: "egress",
  });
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
  }, []);
  return (
    <Panel title="Ambienti disponibili per nuovi lavori">
      <p>
        Ambiente definisce immagine e backend. Durata e riuso si configurano nella regola. Backend
        SSH devono essere registrati da amministratore.
      </p>
      {error && <Notice tone="error">{error}</Notice>}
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
              configuration: { image: "overlord-default:codex-node24", user: "1000:1000" },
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
            body: JSON.stringify({ expectedRevision: config?.revision, definition: form }),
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
          Immagine container
          <input
            required
            value={form.configuration.image ?? ""}
            onChange={(e) =>
              setForm({ ...form, configuration: { ...form.configuration, image: e.target.value } })
            }
          />
        </label>
        <p className="helper">
          Immagine deve includere Codex e strumenti necessari. Predefinita viene preparata da
          Compose. Utente resta non-root.
        </p>
        <button className="button button-primary" disabled={busy || !config}>
          Salva ambiente
        </button>
      </form>
    </Panel>
  );
}
