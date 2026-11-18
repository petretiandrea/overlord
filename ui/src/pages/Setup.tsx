import { useEffect, useState } from "react";
import { CheckCircle2, Circle } from "lucide-react";
import type { EnvironmentBlueprint, OrchestrationConfig, Work } from "@overlord/core/domain";
import { api, type AgentDefinition } from "../api";
import { Notice, PageHeader, Panel } from "../components";

type Engine = "codex" | "claude";
type Toolchain = "node" | "python" | "custom";
const defaultBase = "overlord-default:codex-node24";

export const roles = {
  developer: {
    label: "Sviluppatore",
    name: "Sviluppatore",
    instructions:
      "Sei uno sviluppatore software. Leggi il codice prima di modificarlo, fai cambiamenti piccoli e verificabili, esegui i test del progetto e descrivi cosa hai fatto e perché.",
  },
  reviewer: {
    label: "Revisore di codice",
    name: "Revisore",
    instructions:
      "Sei un revisore di codice. Leggi le modifiche e il codice circostante, cerca bug, regressioni e test mancanti e rispondi con osservazioni concrete ordinate per gravità. Non modificare il codice.",
  },
  custom: { label: "Personalizzato", name: "", instructions: "" },
} as const;
export type Role = keyof typeof roles;

/** Commands that turn the bundled base image into the project's toolchain. */
export const toolchains: Record<Toolchain, { label: string; initialize: string[]; hint: string }> =
  {
    node: {
      label: "Node.js / TypeScript",
      initialize: [],
      hint: "Node 24, npm, git e GitHub CLI sono già nell'immagine di base.",
    },
    python: {
      label: "Python",
      initialize: [
        "apt-get update && apt-get install -y python3 python3-pip python3-venv && rm -rf /var/lib/apt/lists/*",
      ],
      hint: "Aggiunge Python 3, pip e venv all'immagine di base.",
    },
    custom: {
      label: "Altro (comandi miei)",
      initialize: [],
      hint: "Scrivi tu i comandi di installazione. Vengono eseguiti una volta, con rete e come root, quando si costruisce l'immagine.",
    },
  };

const lines = (value: string) =>
  value
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
const slug = (value: string) =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 40);

const titles = ["Motore", "Agente", "Ambiente", "Prova"];

export function SetupPage() {
  const [step, setStep] = useState(0);
  const [engine, setEngine] = useState<Engine>("codex");
  const [codexOk, setCodexOk] = useState(false);
  const [claudeOk, setClaudeOk] = useState(false);
  const [claudeToken, setClaudeToken] = useState("");
  const [role, setRole] = useState<Role>("developer");
  const [agentName, setAgentName] = useState<string>(roles.developer.name);
  const [instructions, setInstructions] = useState<string>(roles.developer.instructions);
  const [config, setConfig] = useState<OrchestrationConfig & { revision: number }>();
  const [envMode, setEnvMode] = useState<"existing" | "new">("existing");
  const [envId, setEnvId] = useState("");
  const [envName, setEnvName] = useState("progetto");
  const [toolchain, setToolchain] = useState<Toolchain>("node");
  const [initialize, setInitialize] = useState("");
  const [setup, setSetup] = useState("");
  const [verify, setVerify] = useState("");
  const [runTest, setRunTest] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [log, setLog] = useState<string[]>([]);

  async function refresh() {
    const [codex, claude, next] = await Promise.all([
      api<{ codex: boolean }>("/setup/status"),
      api<{ configured: boolean }>("/setup/claude"),
      api<{ configuration: OrchestrationConfig & { revision: number } }>(
        "/orchestration/configuration",
      ),
    ]);
    setCodexOk(codex.codex);
    setClaudeOk(claude.configured);
    setConfig(next.configuration);
    setEnvId((current) => current || next.configuration.environments[0]?.id || "");
    if (!next.configuration.environments.length) setEnvMode("new");
  }
  useEffect(() => {
    void refresh().catch((e) => setError(String(e)));
    const timer = setInterval(() => void refresh().catch(() => {}), 4000);
    return () => clearInterval(timer);
  }, []);

  const engineReady = engine === "codex" ? codexOk : claudeOk;
  const newEnvId = slug(envName) || "progetto";
  const blueprint: EnvironmentBlueprint = {
    base: defaultBase,
    initialize: toolchain === "custom" ? lines(initialize) : toolchains[toolchain].initialize,
    setup: lines(setup),
    verify: lines(verify),
    timeoutMs: 600000,
    env: {},
    cache: true,
  };
  const environmentLabel = envMode === "existing" ? envId : newEnvId;
  const canNext = [
    engineReady,
    agentName.trim().length > 0,
    envMode === "existing" ? !!envId : !!slug(envName),
    true,
  ][step];

  async function finish() {
    setBusy(true);
    setError("");
    setLog([]);
    const done: string[] = [];
    try {
      const agent = await api<AgentDefinition>("/agents", {
        method: "POST",
        body: JSON.stringify({
          name: agentName.trim(),
          instructions,
          enabled: true,
          agentSelection: { provider: engine },
        }),
      });
      done.push(`Agente «${agent.name}» creato.`);
      setLog([...done]);
      if (envMode === "new") {
        if (config?.environments.some((env) => env.id === newEnvId))
          throw new Error(`Esiste già un ambiente «${newEnvId}»: scegli un altro nome.`);
        await api(`/definitions/environments/${encodeURIComponent(newEnvId)}`, {
          method: "PUT",
          body: JSON.stringify({
            expectedRevision: config?.revision,
            definition: {
              id: newEnvId,
              version: 1,
              backend: "docker",
              capabilities: ["exec"],
              configuration: { user: "1000:1000" },
              blueprint,
              network: "egress",
            },
          }),
        });
        done.push(`Ambiente «${newEnvId}» creato.`);
        setLog([...done]);
      }
      if (runTest) {
        const work = await api<Work>("/work", {
          method: "POST",
          body: JSON.stringify({
            prompt:
              "Presentati in due righe, poi controlla l'ambiente: mostra le versioni di git, node e degli strumenti principali del progetto e scrivi un breve riepilogo. Non modificare nulla.",
            agentId: agent.id,
            environmentId: environmentLabel,
            idempotencyKey: crypto.randomUUID(),
          }),
        });
        history.pushState(null, "", `/app/dashboard?work=${encodeURIComponent(work.id)}`);
        dispatchEvent(new PopStateEvent("popstate"));
        return;
      }
      setStep(4);
    } catch (reason) {
      setError(
        (reason instanceof Error ? reason.message : String(reason)) +
          (done.length ? ` Già fatto: ${done.join(" ")}` : ""),
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <PageHeader
        eyebrow="CONFIGURAZIONE"
        title="Configurazione guidata"
        description="In quattro passi hai un agente pronto: scegli il motore, descrivi l'agente, prepara il suo ambiente e prova subito con un lavoro che non modifica nulla."
      />
      {error && <Notice tone="error">{error}</Notice>}
      <ol className="progress-steps" aria-label="Passi">
        {titles.map((title, index) => (
          <li
            key={title}
            className={`progress-step ${index < step ? "progress-done" : index === step ? "progress-current" : ""}`}
          >
            {index < step ? <CheckCircle2 size={16} /> : <Circle size={16} />} {index + 1}. {title}
          </li>
        ))}
      </ol>
      {step === 0 && (
        <Panel title="1. Quale motore farà il lavoro?">
          <p className="panel-description">
            Il motore è il programma che ragiona e scrive il codice. Usa il tuo abbonamento: non
            servono altre chiavi.
          </p>
          <div className="form-grid">
            <label>
              <input
                type="radio"
                checked={engine === "codex"}
                onChange={() => setEngine("codex")}
              />{" "}
              Codex (abbonamento ChatGPT) {codexOk ? "· collegato" : "· da collegare"}
            </label>
            <label>
              <input
                type="radio"
                checked={engine === "claude"}
                onChange={() => setEngine("claude")}
              />{" "}
              Claude Code (abbonamento Claude o chiave API){" "}
              {claudeOk ? "· collegato" : "· da collegare"}
            </label>
          </div>
          {engine === "codex" && !codexOk && (
            <Notice>
              Codex richiede un accesso con codice dispositivo. Aprilo in{" "}
              <a href="/app/integrations" target="_blank" rel="noreferrer">
                Connessioni
              </a>
              , completa l'accesso e torna qui: questa pagina si aggiorna da sola.
            </Notice>
          )}
          {engine === "claude" && !claudeOk && (
            <form
              className="form-grid"
              onSubmit={(event) => {
                event.preventDefault();
                setBusy(true);
                setError("");
                void api("/setup/claude", {
                  method: "PUT",
                  body: JSON.stringify({ kind: "oauth", value: claudeToken }),
                })
                  .then(() => {
                    setClaudeToken("");
                    return refresh();
                  })
                  .catch((e) => setError(e instanceof Error ? e.message : String(e)))
                  .finally(() => setBusy(false));
              }}
            >
              <p className="helper">
                Sul tuo computer esegui <code>claude setup-token</code> e incolla qui il token. Per
                una chiave API usa la scheda in Connessioni.
              </p>
              <label>
                Token
                <input
                  type="password"
                  autoComplete="off"
                  required
                  value={claudeToken}
                  onChange={(event) => setClaudeToken(event.target.value)}
                />
              </label>
              <button className="button button-primary" disabled={busy}>
                Salva token
              </button>
            </form>
          )}
        </Panel>
      )}
      {step === 1 && (
        <Panel title="2. Che ruolo ha l'agente?">
          <p className="panel-description">
            Le istruzioni dicono all'agente come lavorare. Puoi cambiarle quando vuoi dalla pagina
            Agenti.
          </p>
          <div className="form-grid">
            <label>
              Ruolo di partenza
              <select
                value={role}
                onChange={(event) => {
                  const next = event.target.value as Role;
                  setRole(next);
                  if (next !== "custom") {
                    setAgentName(roles[next].name);
                    setInstructions(roles[next].instructions);
                  }
                }}
              >
                {Object.entries(roles).map(([id, value]) => (
                  <option key={id} value={id}>
                    {value.label}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Nome
              <input
                required
                maxLength={100}
                value={agentName}
                onChange={(event) => setAgentName(event.target.value)}
              />
            </label>
            <label>
              Istruzioni
              <textarea
                rows={6}
                maxLength={20000}
                value={instructions}
                onChange={(event) => setInstructions(event.target.value)}
              />
            </label>
          </div>
          {role === "reviewer" && (
            <p className="helper">
              Il ruolo di revisore è solo nelle istruzioni: l'impossibilità di pubblicare non è
              ancora imposta dal sistema.
            </p>
          )}
        </Panel>
      )}
      {step === 2 && (
        <Panel title="3. In quale ambiente lavora?">
          <p className="panel-description">
            L'ambiente è la macchina isolata con gli strumenti del tuo progetto. Se non li conosci
            ancora, parti da quello di base: puoi modificarlo in Ambienti.
          </p>
          {!!config?.environments.length && (
            <div className="form-grid">
              <label>
                <input
                  type="radio"
                  checked={envMode === "existing"}
                  onChange={() => setEnvMode("existing")}
                />{" "}
                Usa un ambiente che c'è già
              </label>
              {envMode === "existing" && (
                <select value={envId} onChange={(event) => setEnvId(event.target.value)}>
                  {config.environments.map((env) => (
                    <option key={env.id} value={env.id}>
                      {env.id}
                    </option>
                  ))}
                </select>
              )}
              <label>
                <input
                  type="radio"
                  checked={envMode === "new"}
                  onChange={() => setEnvMode("new")}
                />{" "}
                Creane uno nuovo
              </label>
            </div>
          )}
          {envMode === "new" && (
            <div className="form-grid">
              <label>
                Nome (diventa l'identificativo: <code>{newEnvId}</code>)
                <input value={envName} onChange={(event) => setEnvName(event.target.value)} />
              </label>
              <label>
                Con quali strumenti?
                <select
                  value={toolchain}
                  onChange={(event) => setToolchain(event.target.value as Toolchain)}
                >
                  {Object.entries(toolchains).map(([id, value]) => (
                    <option key={id} value={id}>
                      {value.label}
                    </option>
                  ))}
                </select>
              </label>
              <p className="helper">{toolchains[toolchain].hint}</p>
              {toolchain === "custom" && (
                <label>
                  Installazione (un comando per riga)
                  <textarea
                    value={initialize}
                    onChange={(event) => setInitialize(event.target.value)}
                  />
                </label>
              )}
              <label>
                Preparazione del progetto <span className="optional">facoltativa</span>
                <textarea
                  placeholder="npm ci"
                  value={setup}
                  onChange={(event) => setSetup(event.target.value)}
                />
              </label>
              <p className="helper">
                Eseguita una volta per ogni repository scaricato, dentro la sua cartella (per
                esempio installare le dipendenze).
              </p>
              <label>
                Verifica <span className="optional">facoltativa</span>
                <textarea
                  placeholder={"npm test\nnpm run lint"}
                  value={verify}
                  onChange={(event) => setVerify(event.target.value)}
                />
              </label>
              <p className="helper">
                Comandi che Overlord esegue da sé per controllare il lavoro dell'agente prima di una
                pull request.
              </p>
            </div>
          )}
        </Panel>
      )}
      {step === 3 && (
        <Panel title="4. Riepilogo e prova">
          <p>
            Creo l'agente <strong>{agentName}</strong> con il motore{" "}
            <strong>{engine === "codex" ? "Codex" : "Claude Code"}</strong>
            {envMode === "new" ? (
              <>
                , insieme a un nuovo ambiente <strong>{newEnvId}</strong> (
                {toolchains[toolchain].label})
              </>
            ) : (
              <>
                , nell'ambiente <strong>{envId}</strong>
              </>
            )}
            .
          </p>
          <label>
            <input
              type="checkbox"
              checked={runTest}
              onChange={(event) => setRunTest(event.target.checked)}
            />{" "}
            Avvia subito un lavoro di prova
          </label>
          <p className="helper">
            La prova chiede all'agente di presentarsi e di mostrare le versioni degli strumenti,
            senza modificare nulla. La prima volta costruisce l'immagine dell'ambiente e può
            richiedere alcuni minuti; useranno un po' del tuo abbonamento.
          </p>
          {!!log.length && <Notice tone="success">{log.join(" ")}</Notice>}
        </Panel>
      )}
      {step === 4 && (
        <Panel title="Fatto">
          <p>{log.join(" ")} L'agente è pronto.</p>
          <p>
            <a className="button button-primary" href="/app/dashboard">
              Avvia un lavoro
            </a>
          </p>
        </Panel>
      )}
      {step < 4 && (
        <div className="actions-row">
          {step > 0 && (
            <button className="button" disabled={busy} onClick={() => setStep(step - 1)}>
              Indietro
            </button>
          )}
          {step < 3 ? (
            <button
              className="button button-primary"
              disabled={!canNext}
              onClick={() => setStep(step + 1)}
            >
              Avanti
            </button>
          ) : (
            <button className="button button-primary" disabled={busy} onClick={() => void finish()}>
              {busy ? "Creazione…" : runTest ? "Crea e avvia la prova" : "Crea"}
            </button>
          )}
          {step === 0 && !engineReady && (
            <span className="helper">Collega il motore per continuare.</span>
          )}
        </div>
      )}
    </>
  );
}
