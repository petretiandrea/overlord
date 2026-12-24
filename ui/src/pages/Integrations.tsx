import { useEffect, useState } from "react";
import { CheckCircle2, Copy, ExternalLink, RefreshCw, Unplug } from "lucide-react";
import { api } from "../api";
import { Badge, Notice, PageHeader, Panel, Steps } from "../components";
import { claudeSteps, codexSteps, githubSteps, linearSteps } from "../integrationSteps";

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
  kind: "oauth" | null;
  remedy: string | null;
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
    remedy: null,
  });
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
      else setMessage(`Open: ${url}`);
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
      if (!popup) throw new Error("Enable popups to create the GitHub App");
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
      setMessage("Complete the creation on GitHub. The app will be linked through the callback.");
    } catch (reason) {
      popup?.close();
      setError(String(reason));
    }
  }

  async function createLinearApp() {
    if (!publicUrl) {
      setError("Enter the public HTTPS URL");
      return;
    }
    await openUrl(`/linear/manifest-url?publicUrl=${encodeURIComponent(publicUrl)}`);
  }

  return (
    <>
      <PageHeader
        eyebrow="SET UP"
        title="Integrations"
        description="Connect the services Overlord uses: the agent engines (Codex, Claude Code), GitHub for code and Linear for tickets. Credentials stay on the server and are never shown. Slack and generic webhooks are managed under Automations."
      />
      {error && <Notice tone="error">{error}</Notice>}
      {message && <Notice tone="success">{message}</Notice>}
      <div className="integration-grid">
        <Panel
          title="Codex (ChatGPT)"
          action={
            <Badge
              value={
                codexLogin?.state === "login_required"
                  ? "Login required"
                  : codex
                    ? "Connected"
                    : "Not connected"
              }
            />
          }
        >
          <Steps
            {...codexSteps({
              connected: codex && codexLogin?.state !== "login_required",
              loginRunning: job?.state === "running",
              codeShown: !!job?.deviceCode,
            })}
          />
          <p className="panel-description">
            Uses your ChatGPT subscription. The login is shared across Overlord workspaces.
          </p>
          {codexLogin && (
            <p className="panel-description">
              {codexLogin.state === "login_required"
                ? "Login required: the saved login is no longer valid, renew it."
                : codexLogin.state === "in_use"
                  ? `In use by Work ${codexLogin.workId ?? ""}. Other Codex Works stay queued.`
                  : "Login active: free for the next execution."}
            </p>
          )}
          <div className="actions-row">
            <button
              className="button button-primary"
              disabled={busy || job?.state === "running"}
              onClick={() =>
                void perform(async () => {
                  await api("/setup/login/codex", { method: "POST" });
                  setMessage("Login started. Wait for the device code.");
                })
              }
            >
              {codex ? "Renew login" : "Connect Codex"}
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
                Stop
              </button>
            )}
          </div>
          {job && (
            <div className="connection-detail">
              <strong>
                {job.state === "running"
                  ? "Authentication in progress"
                  : job.state === "done"
                    ? "Login completed"
                    : "Login failed"}
              </strong>
              {job.deviceCode && job.state === "running" && (
                <div className="device-code">
                  <code>{job.deviceCode}</code>
                  <button
                    className="button button-secondary"
                    aria-label="Copy code"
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
                Open Codex page <ExternalLink size={14} />
              </a>
              <details>
                <summary>CLI output</summary>
                <pre>{job.output}</pre>
              </details>
            </div>
          )}
        </Panel>
        <Panel
          title="Claude Code"
          action={<Badge value={claude.configured ? "Connected" : "Not connected"} />}
        >
          <Steps {...claudeSteps({ configured: claude.configured })} />
          <p className="panel-description">
            Uses your Claude subscription through the setup-token token. The credential stays on the
            Overlord server and is never shown or passed to the repository.
          </p>
          {claude.remedy && <p className="helper">{claude.remedy}</p>}
          {claude.configured && (
            <p className="connected-line">
              <CheckCircle2 size={17} /> Subscription token ·{" "}
              {claude.source === "stored"
                ? "saved from this page"
                : "read from the server environment"}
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
                    body: JSON.stringify({ kind: "oauth", value: claudeSecret }),
                  }),
                );
                setClaudeSecret("");
                setMessage("Claude Code credential saved.");
              });
            }}
          >
            <label>
              Token
              <input
                type="password"
                autoComplete="off"
                value={claudeSecret}
                onChange={(event) => setClaudeSecret(event.target.value)}
                placeholder={claude.source === "stored" ? "Already saved: paste to replace it" : ""}
                required
              />
            </label>
            <div className="form-actions">
              <button className="button button-primary" disabled={busy}>
                Save credential
              </button>
              {claude.source === "stored" && (
                <button
                  type="button"
                  className="button button-secondary"
                  disabled={busy}
                  onClick={() =>
                    void perform(async () => {
                      setClaude(await api<ClaudeStatus>("/setup/claude", { method: "DELETE" }));
                      setMessage("Credential removed.");
                    })
                  }
                >
                  Remove
                </button>
              )}
            </div>
          </form>
          <details className="subsection">
            <summary>How do I get the subscription token?</summary>
            <ol>
              <li>On your computer, install Claude Code and sign in with your account.</li>
              <li>
                Run <code>claude setup-token</code> in a terminal: it prints a long-lived token.
              </li>
              <li>Paste it above. To change accounts, repeat and replace it.</li>
            </ol>
            <p className="helper">
              A token saved here takes precedence over <code>CLAUDE_CODE_OAUTH_TOKEN</code> in the
              server environment. To use Claude Code, choose the "Claude Code" engine under{" "}
              <a href="/app/agents">Agents</a>.
            </p>
          </details>
        </Panel>
        <Panel
          title="GitHub"
          action={<Badge value={github?.configured ? "Connected" : "Not connected"} />}
        >
          <Steps
            {...githubSteps({
              appCreated: !!github?.configured,
              accessVerified: githubProjects.some((project) => project.installed),
            })}
          />
          <p className="panel-description">
            Cloning, push and pull requests use the GitHub App identity inside the containers.
          </p>
          {github?.configured && (
            <p className="connected-line">
              <CheckCircle2 size={17} /> {github.slug ?? "App configured"}
            </p>
          )}
          <div className="form-grid">
            <label>
              App name
              <input value={githubName} onChange={(event) => setGithubName(event.target.value)} />
            </label>
            <label>
              GitHub organization <span className="optional">optional</span>
              <input
                value={githubOwner}
                onChange={(event) => setGithubOwner(event.target.value)}
                placeholder="org"
              />
            </label>
          </div>
          <div className="actions-row">
            <button className="button button-primary" onClick={() => void createGitHubApp()}>
              Create GitHub App
            </button>
            <button
              className="button button-secondary"
              disabled={!github?.configured}
              onClick={() => void openUrl("/github/app/install-url")}
            >
              Install on repositories <ExternalLink size={15} />
            </button>
          </div>
          <details className="subsection">
            <summary>Connect an existing app</summary>
            <form
              className="stack compact"
              onSubmit={(event) => {
                event.preventDefault();
                void perform(async () => {
                  if (!pem) throw new Error("Select the PEM key");
                  await api("/github/app/config", {
                    method: "POST",
                    body: JSON.stringify({ appId, privateKey: await pem.text() }),
                  });
                  setPem(null);
                  setMessage("GitHub App connected.");
                });
              }}
            >
              <label>
                App ID
                <input value={appId} onChange={(event) => setAppId(event.target.value)} required />
              </label>
              <label>
                Private key (PEM)
                <input
                  type="file"
                  accept=".pem"
                  onChange={(event) => setPem(event.target.files?.[0] ?? null)}
                  required
                />
              </label>
              <button className="button button-secondary" disabled={busy}>
                Connect app
              </button>
            </form>
          </details>
          <button
            className="text-button"
            onClick={() =>
              void perform(async () => setGithubProjects(await api("/github/app/projects")))
            }
          >
            Check access to projects <RefreshCw size={14} />
          </button>
          {githubProjects.map((project) => (
            <p className="status-row" key={project.id}>
              {project.installed ? <CheckCircle2 size={16} /> : <Unplug size={16} />} {project.id} ·{" "}
              {project.installed ? "access verified" : project.error}
            </p>
          ))}
        </Panel>
        <Panel
          title="Linear"
          action={
            <Badge
              value={
                linear.length
                  ? "Connected"
                  : linearConfig?.configured
                    ? "Not installed"
                    : "Not configured"
              }
            />
          }
        >
          <Steps
            {...linearSteps({
              publicUrl: publicUrl.trim().length > 0,
              credentialsSaved: !!linearConfig?.configured,
              installed: linear.length > 0,
            })}
          />
          <p className="panel-description">
            Linear triggers tasks and receives updates. Workspace management stays in Overlord.
          </p>
          {linear.length > 0 && (
            <p className="connected-line">
              <CheckCircle2 size={17} /> {linear.join(", ")}
            </p>
          )}
          <div className="form-grid">
            <label>
              Public HTTPS URL
              <input
                type="url"
                value={publicUrl}
                onChange={(event) => setPublicUrl(event.target.value)}
                placeholder="https://overlord.example.com"
              />
            </label>
            <div className="form-inline-action">
              <button className="button button-secondary" onClick={() => void createLinearApp()}>
                Create Agent app <ExternalLink size={15} />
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
                setMessage("Linear app saved.");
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
                  linearConfig?.hasClientSecret ? "Already configured: re-enter to update" : ""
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
                  linearConfig?.hasWebhookSecret ? "Already configured: re-enter to update" : ""
                }
                required
              />
            </label>
            <div className="form-actions">
              <button className="button button-primary" disabled={busy}>
                Save Linear app
              </button>
            </div>
          </form>
          <div className="actions-row">
            <button
              className="button button-secondary"
              disabled={!linearConfig?.configured}
              onClick={() => void openUrl("/linear/install-url")}
            >
              Connect workspace <ExternalLink size={15} />
            </button>
          </div>
          <p className="helper">
            Model and reasoning are chosen under <a href="/app/agents">Agents</a>. Events and
            assignments are configured only under <a href="/app/settings?tab=triggers">Triggers</a>.
          </p>
        </Panel>
      </div>
    </>
  );
}
