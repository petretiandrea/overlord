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
}

interface ClaudeStatus {
  configured: boolean;
  source: "stored" | "environment" | null;
  kind: "oauth" | "api_key" | null;
}

type CodexLogin = {
  state: "active" | "in_use" | "login_required";
  workId: string | null;
};
export function IntegrationsPage() {
  const [codex, setCodex] = useState(false);
  const [codexLogin, setCodexLogin] = useState<CodexLogin | null>(null);
  const [claude, setClaude] = useState<ClaudeStatus>({
    configured: false,
    source: null,
    kind: null,
  });
  const [claudeKind, setClaudeKind] = useState<"oauth" | "api_key">("oauth");
  const [claudeSecret, setClaudeSecret] = useState("");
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
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function refresh() {
    try {
      const [codexState, claudeState, loginJob, githubState, linearState, config] =
        await Promise.all([
          api<{ codex: boolean; login?: CodexLogin }>("/setup/status"),
          api<ClaudeStatus>("/setup/claude"),
          api<LoginJob | null>("/setup/job"),
          api<{ configured: boolean; slug?: string }>("/github/app/status"),
          api<{ organizations: string[] }>("/linear/status").catch(() => ({ organizations: [] })),
          api<LinearConfig>("/linear/config"),
        ]);
      setCodex(codexState.codex);
      setCodexLogin(codexState.login ?? null);
      setClaude(claudeState);
      setJob(loginJob);
      setGithub(githubState);
      setLinear(linearState.organizations);
      setLinearConfig((previous) => {
        if (!previous) {
          setPublicUrl(config.publicUrl);
          setClientId(config.clientId);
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
        eyebrow="COLLEGAMENTI"
        title="Connessioni"
        description="Collega i servizi che Overlord usa: i motori degli agenti (Codex, Claude Code), GitHub per il codice e Linear per i ticket. Le credenziali restano sul server e non vengono mai mostrate. Slack e webhook generici si gestiscono in Automazioni."
      />
      {error && <Notice tone="error">{error}</Notice>}
      {message && <Notice tone="success">{message}</Notice>}
      <div className="integration-grid">
        <Panel
          title="Codex ChatGPT"
          action={
            <Badge
              value={
                codexLogin?.state === "login_required"
                  ? "Login richiesto"
                  : codex
                    ? "Connesso"
                    : "Da connettere"
              }
            />
          }
        >
          <p className="panel-description">
            Usa il tuo abbonamento ChatGPT. Il login è condiviso tra i workspace Overlord.
          </p>
          {codexLogin && (
            <p className="panel-description">
              {codexLogin.state === "login_required"
                ? "Login richiesto: il login salvato non è più valido, rinnovalo."
                : codexLogin.state === "in_use"
                  ? `In uso dal Work ${codexLogin.workId ?? ""}. Gli altri Work Codex restano in coda.`
                  : "Login attivo: libero per la prossima esecuzione."}
            </p>
          )}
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
          title="Claude Code"
          action={<Badge value={claude.configured ? "Connesso" : "Da connettere"} />}
        >
          <p className="panel-description">
            Usa il tuo abbonamento Claude (consigliato) o una chiave API Anthropic. La credenziale
            resta sul server di Overlord e non viene mai mostrata né passata al repository.
          </p>
          {claude.configured && (
            <p className="connected-line">
              <CheckCircle2 size={17} />{" "}
              {claude.kind === "oauth" ? "Token dell'abbonamento" : "Chiave API"} ·{" "}
              {claude.source === "stored"
                ? "salvata da questa pagina"
                : "letta dall'ambiente del server"}
            </p>
          )}
          <form
            className="form-grid"
            onSubmit={(event) => {
              event.preventDefault();
              void perform(async () => {
                setClaude(
                  await api<ClaudeStatus>("/setup/claude", {
                    method: "PUT",
                    body: JSON.stringify({ kind: claudeKind, value: claudeSecret }),
                  }),
                );
                setClaudeSecret("");
                setMessage("Credenziale Claude Code salvata.");
              });
            }}
          >
            <label>
              Tipo di credenziale
              <select
                value={claudeKind}
                onChange={(event) => setClaudeKind(event.target.value as "oauth" | "api_key")}
              >
                <option value="oauth">Abbonamento Claude (token di setup-token)</option>
                <option value="api_key">Chiave API Anthropic</option>
              </select>
            </label>
            <label>
              {claudeKind === "oauth" ? "Token" : "Chiave API"}
              <input
                type="password"
                autoComplete="off"
                value={claudeSecret}
                onChange={(event) => setClaudeSecret(event.target.value)}
                placeholder={
                  claude.source === "stored" ? "Già salvata: incolla per sostituirla" : ""
                }
                required
              />
            </label>
            <div className="form-actions">
              <button className="button button-primary" disabled={busy}>
                Salva credenziale
              </button>
              {claude.source === "stored" && (
                <button
                  type="button"
                  className="button button-secondary"
                  disabled={busy}
                  onClick={() =>
                    void perform(async () => {
                      setClaude(await api<ClaudeStatus>("/setup/claude", { method: "DELETE" }));
                      setMessage("Credenziale rimossa.");
                    })
                  }
                >
                  Rimuovi
                </button>
              )}
            </div>
          </form>
          <details className="subsection">
            <summary>Come ottengo il token dell'abbonamento?</summary>
            <ol>
              <li>Sul tuo computer installa Claude Code e accedi con il tuo account.</li>
              <li>
                Esegui <code>claude setup-token</code> in un terminale: stampa un token di lunga
                durata.
              </li>
              <li>Incollalo qui sopra. Per cambiare account, ripeti e sostituisci.</li>
            </ol>
            <p className="helper">
              Un token salvato qui ha la precedenza su <code>CLAUDE_CODE_OAUTH_TOKEN</code> e{" "}
              <code>ANTHROPIC_API_KEY</code> dell'ambiente del server. Per usare Claude Code scegli
              il motore "Claude Code" in <a href="/app/agents">Agenti</a>.
            </p>
          </details>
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
          <p className="helper">
            Modello e ragionamento si scelgono in <a href="/app/agents">Agenti</a>. Eventi e
            assegnazioni si configurano solo in <a href="/app/orchestration">Regole Linear</a>.
          </p>
        </Panel>
      </div>
    </>
  );
}
