import { useEffect, useState } from "react";
import { CheckCircle2, Copy, ExternalLink, RefreshCw, Unplug } from "lucide-react";
import { api } from "../api";
import { Badge, Notice, PageHeader, Panel } from "../components";

interface LoginJob {
  state: "running" | "done" | "failed";
  output: string;
  deviceCode?: string;
}
interface LinearConfig {
  configured: boolean;
  publicUrl: string;
  clientId: string;
  hasClientSecret: boolean;
  hasWebhookSecret: boolean;
  models: string[];
  modelCatalog: {
    id: string;
    efforts: string[];
    defaultEffort: string | null;
    isDefault: boolean;
  }[];
  automaticModels: boolean;
}

export function IntegrationsPage() {
  const [codex, setCodex] = useState(false);
  const [job, setJob] = useState<LoginJob | null>(null);
  const [github, setGithub] = useState<{ configured: boolean; slug?: string } | null>(null);
  const [githubProjects, setGithubProjects] = useState<
    { id: string; installed: boolean; error?: string }[]
  >([]);
  const [linear, setLinear] = useState<string[]>([]);
  const [linearConfig, setLinearConfig] = useState<LinearConfig | null>(null);
  const [githubName, setGithubName] = useState("Overlord");
  const [githubOwner, setGithubOwner] = useState("");
  const [appId, setAppId] = useState("");
  const [pem, setPem] = useState<File | null>(null);
  const [publicUrl, setPublicUrl] = useState("");
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [webhookSecret, setWebhookSecret] = useState("");
  const [models, setModels] = useState("");
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function refresh() {
    try {
      const [codexState, loginJob, githubState, linearState, config] = await Promise.all([
        api<{ codex: boolean }>("/setup/status"),
        api<LoginJob | null>("/setup/job"),
        api<{ configured: boolean; slug?: string }>("/github/app/status"),
        api<{ organizations: string[] }>("/linear/status").catch(() => ({ organizations: [] })),
        api<LinearConfig>("/linear/config"),
      ]);
      setCodex(codexState.codex);
      setJob(loginJob);
      setGithub(githubState);
      setLinear(linearState.organizations);
      setLinearConfig((previous) => {
        if (!previous) {
          setPublicUrl(config.publicUrl);
          setClientId(config.clientId);
          setModels(config.models.join("\n"));
        }
        return config;
      });
    } catch (reason) {
      setError(String(reason));
    }
  }
  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), 3000);
    return () => clearInterval(timer);
  }, []);

  async function perform(action: () => Promise<void>) {
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await action();
      await refresh();
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusy(false);
    }
  }

  async function openUrl(path: string) {
    const popup = window.open("about:blank", "_blank");
    try {
      const { url } = await api<{ url: string }>(path);
      if (popup) popup.location.href = url;
      else setMessage(`Apri: ${url}`);
    } catch (reason) {
      popup?.close();
      setError(String(reason));
    }
  }

  async function createGitHubApp() {
    const popup = window.open("about:blank", "overlord-github-app");
    try {
      const { action, manifest } = await api<{ action: string; manifest: unknown }>(
        "/github/app/manifest",
        {
          method: "POST",
          body: JSON.stringify({ origin: location.origin, name: githubName, owner: githubOwner }),
        },
      );
      if (!popup) throw new Error("Abilita i popup per creare la GitHub App");
      const form = document.createElement("form");
      form.method = "POST";
      form.action = action;
      form.target = "overlord-github-app";
      const field = document.createElement("input");
      field.name = "manifest";
      field.type = "hidden";
      field.value = JSON.stringify(manifest);
      form.append(field);
      document.body.append(form);
      form.submit();
      form.remove();
      setMessage("Completa la creazione su GitHub. L’app verrà collegata al callback.");
    } catch (reason) {
      popup?.close();
      setError(String(reason));
    }
  }

  async function createLinearApp() {
    if (!publicUrl) {
      setError("Inserisci l’URL pubblico HTTPS");
      return;
    }
    await openUrl(`/linear/manifest-url?publicUrl=${encodeURIComponent(publicUrl)}`);
  }

  return (
    <>
      <PageHeader
        eyebrow="CONNESSIONI"
        title="Integrazioni"
        description="Collega Codex, GitHub e Linear. Le credenziali vengono conservate dall’host Overlord."
      />
      {error && <Notice tone="error">{error}</Notice>}
      {message && <Notice tone="success">{message}</Notice>}
      <div className="integration-grid">
        <Panel
          title="Codex ChatGPT"
          action={<Badge value={codex ? "Connesso" : "Da connettere"} />}
        >
          <p className="panel-description">
            Usa il tuo abbonamento ChatGPT. Il login è condiviso tra i workspace Overlord.
          </p>
          <div className="actions-row">
            <button
              className="button button-primary"
              disabled={busy || job?.state === "running"}
              onClick={() =>
                void perform(async () => {
                  await api("/setup/login/codex", { method: "POST" });
                  setMessage("Login avviato. Attendi il codice dispositivo.");
                })
              }
            >
              {codex ? "Rinnova login" : "Collega Codex"}
            </button>
            {job?.state === "running" && (
              <button
                className="button button-secondary"
                onClick={() =>
                  void perform(async () => {
                    await api("/setup/job", { method: "DELETE" });
                  })
                }
              >
                Interrompi
              </button>
            )}
          </div>
          {job && (
            <div className="connection-detail">
              <strong>
                {job.state === "running"
                  ? "Autenticazione in corso"
                  : job.state === "done"
                    ? "Login completato"
                    : "Login fallito"}
              </strong>
              {job.deviceCode && job.state === "running" && (
                <div className="device-code">
                  <code>{job.deviceCode}</code>
                  <button
                    className="button button-secondary"
                    aria-label="Copia codice"
                    onClick={() => void navigator.clipboard.writeText(job.deviceCode!)}
                  >
                    <Copy size={16} />
                  </button>
                </div>
              )}
              <a
                href="https://auth.openai.com/codex/device"
                target="_blank"
                rel="noopener noreferrer"
              >
                Apri pagina Codex <ExternalLink size={14} />
              </a>
              <details>
                <summary>Output CLI</summary>
                <pre>{job.output}</pre>
              </details>
            </div>
          )}
        </Panel>
        <Panel
          title="GitHub App"
          action={<Badge value={github?.configured ? "Connesso" : "Da connettere"} />}
        >
          <p className="panel-description">
            Clonazione, push e pull request usano l’identità della GitHub App nei container.
          </p>
          {github?.configured && (
            <p className="connected-line">
              <CheckCircle2 size={17} /> {github.slug ?? "App configurata"}
            </p>
          )}
          <div className="form-grid">
            <label>
              Nome app
              <input value={githubName} onChange={(event) => setGithubName(event.target.value)} />
            </label>
            <label>
              Organizzazione GitHub <span className="optional">facoltativa</span>
              <input
                value={githubOwner}
                onChange={(event) => setGithubOwner(event.target.value)}
                placeholder="org"
              />
            </label>
          </div>
          <div className="actions-row">
            <button className="button button-primary" onClick={() => void createGitHubApp()}>
              Crea GitHub App
            </button>
            <button
              className="button button-secondary"
              disabled={!github?.configured}
              onClick={() => void openUrl("/github/app/install-url")}
            >
              Installa sui repository <ExternalLink size={15} />
            </button>
          </div>
          <details className="subsection">
            <summary>Collega un’app già esistente</summary>
            <form
              className="stack compact"
              onSubmit={(event) => {
                event.preventDefault();
                void perform(async () => {
                  if (!pem) throw new Error("Seleziona la chiave PEM");
                  await api("/github/app/config", {
                    method: "POST",
                    body: JSON.stringify({ appId, privateKey: await pem.text() }),
                  });
                  setPem(null);
                  setMessage("GitHub App collegata.");
                });
              }}
            >
              <label>
                App ID
                <input value={appId} onChange={(event) => setAppId(event.target.value)} required />
              </label>
              <label>
                Chiave privata PEM
                <input
                  type="file"
                  accept=".pem"
                  onChange={(event) => setPem(event.target.files?.[0] ?? null)}
                  required
                />
              </label>
              <button className="button button-secondary" disabled={busy}>
                Collega app
              </button>
            </form>
          </details>
          <button
            className="text-button"
            onClick={() =>
              void perform(async () => setGithubProjects(await api("/github/app/projects")))
            }
          >
            Verifica accesso ai progetti <RefreshCw size={14} />
          </button>
          {githubProjects.map((project) => (
            <p className="status-row" key={project.id}>
              {project.installed ? <CheckCircle2 size={16} /> : <Unplug size={16} />} {project.id} ·{" "}
              {project.installed ? "accesso verificato" : project.error}
            </p>
          ))}
        </Panel>
        <Panel
          title="Linear Agent"
          action={
            <Badge
              value={
                linear.length
                  ? "Connesso"
                  : linearConfig?.configured
                    ? "Da installare"
                    : "Da configurare"
              }
            />
          }
        >
          <p className="panel-description">
            Linear attiva i task e riceve gli aggiornamenti. La gestione dei workspace resta in
            Overlord.
          </p>
          {linear.length > 0 && (
            <p className="connected-line">
              <CheckCircle2 size={17} /> {linear.join(", ")}
            </p>
          )}
          <div className="form-grid">
            <label>
              URL pubblico HTTPS
              <input
                type="url"
                value={publicUrl}
                onChange={(event) => setPublicUrl(event.target.value)}
                placeholder="https://overlord.example.com"
              />
            </label>
            <div className="form-inline-action">
              <button className="button button-secondary" onClick={() => void createLinearApp()}>
                Crea app Agent <ExternalLink size={15} />
              </button>
            </div>
          </div>
          <form
            className="form-grid"
            onSubmit={(event) => {
              event.preventDefault();
              void perform(async () => {
                await api("/linear/config", {
                  method: "POST",
                  body: JSON.stringify({
                    publicUrl,
                    clientId,
                    clientSecret,
                    webhookSecret,
                    models: models
                      .split(/\r?\n/)
                      .map((item) => item.trim())
                      .filter(Boolean),
                  }),
                });
                setClientSecret("");
                setWebhookSecret("");
                setMessage("App Linear salvata.");
              });
            }}
          >
            <label>
              Client ID
              <input
                value={clientId}
                onChange={(event) => setClientId(event.target.value)}
                required
              />
            </label>
            <label>
              Client secret
              <input
                type="password"
                value={clientSecret}
                onChange={(event) => setClientSecret(event.target.value)}
                placeholder={
                  linearConfig?.hasClientSecret ? "Già configurato: reinserisci per aggiornare" : ""
                }
                required
              />
            </label>
            <label>
              Webhook signing secret
              <input
                type="password"
                value={webhookSecret}
                onChange={(event) => setWebhookSecret(event.target.value)}
                placeholder={
                  linearConfig?.hasWebhookSecret
                    ? "Già configurato: reinserisci per aggiornare"
                    : ""
                }
                required
              />
            </label>
            <div className="form-actions">
              <button className="button button-primary" disabled={busy}>
                Salva app Linear
              </button>
            </div>
          </form>
          <div className="actions-row">
            <button
              className="button button-secondary"
              disabled={!linearConfig?.configured}
              onClick={() => void openUrl("/linear/install-url")}
            >
              Connetti workspace <ExternalLink size={15} />
            </button>
          </div>
          <details className="subsection">
            <summary>Modelli e label Linear</summary>
            <p className="helper">
              Vuoto: Overlord scopre modelli da Codex. Default nelle label usa impostazioni della
              recipe o del provider; scelta effettiva viene verificata nel runtime.
            </p>
            {linearConfig?.modelCatalog?.length ? (
              <div className="task-list">
                {linearConfig.modelCatalog.map((model) => (
                  <div className="related-row" key={model.id}>
                    <strong>
                      {model.id}
                      {model.isDefault ? " · default" : ""}
                    </strong>
                    <small>
                      {model.efforts.length
                        ? `Effort: ${model.efforts.join(", ")} · default ${model.defaultEffort ?? "provider"}`
                        : "Effort da verificare nel runtime"}
                    </small>
                  </div>
                ))}
              </div>
            ) : null}
            <textarea
              value={models}
              onChange={(event) => setModels(event.target.value)}
              rows={4}
              placeholder="Un modello per riga"
            />
            <div className="actions-row">
              <button
                className="button button-secondary"
                disabled={!linearConfig?.configured || busy}
                onClick={() =>
                  void perform(async () => {
                    const result = await api<{ models: string[]; created: number }>(
                      "/linear/models",
                      {
                        method: "PUT",
                        body: JSON.stringify({
                          models: models
                            .split(/\r?\n/)
                            .map((item) => item.trim())
                            .filter(Boolean),
                        }),
                      },
                    );
                    setModels(result.models.join("\n"));
                    setMessage(`Label sincronizzate: ${result.created}`);
                  })
                }
              >
                Salva e sincronizza
              </button>
              <button
                className="text-button"
                disabled={!linearConfig?.configured || busy}
                onClick={() =>
                  void perform(async () => {
                    const result = await api<{ models: string[]; created: number }>(
                      "/linear/models",
                      { method: "PUT", body: JSON.stringify({ models: [] }) },
                    );
                    setModels(result.models.join("\n"));
                    setMessage(`${result.models.length} modelli rilevati.`);
                  })
                }
              >
                Scopri da Codex
              </button>
            </div>
          </details>
        </Panel>
      </div>
    </>
  );
}
