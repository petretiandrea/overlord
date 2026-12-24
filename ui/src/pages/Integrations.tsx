import { useEffect, useState } from "react";
import { ArrowLeft, CheckCircle2, Copy, ExternalLink, RefreshCw, Unplug } from "lucide-react";
import { api } from "../api";
import { Badge, Notice, PageHeader, Panel, Timeline } from "../components";
import {
  claudeSteps,
  codexSteps,
  githubSteps,
  linearSteps,
  type IntegrationSteps,
} from "../integrationSteps";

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

  type FlowId = "codex" | "claude" | "github" | "linear";
  const [open, setOpen] = useState<FlowId | null>(null);
  const [view, setView] = useState(0);
  const codexConnected = codex && codexLogin?.state !== "login_required";
  const flows: Record<FlowId, IntegrationSteps> = {
    codex: codexSteps({
      connected: codexConnected,
      loginRunning: job?.state === "running",
      codeShown: !!job?.deviceCode,
    }),
    claude: claudeSteps({ configured: claude.configured }),
    github: githubSteps({
      appCreated: !!github?.configured,
      accessVerified: githubProjects.some((project) => project.installed),
    }),
    linear: linearSteps({
      publicUrl: publicUrl.trim().length > 0,
      credentialsSaved: !!linearConfig?.configured,
      installed: linear.length > 0,
    }),
  };
  const derived = open ? Math.min(flows[open].current, flows[open].labels.length - 1) : 0;
  useEffect(() => {
    setView(derived);
  }, [open, derived]);
  const rows: {
    id: FlowId;
    name: string;
    what: string;
    group: string;
    connected: boolean;
    status: string;
    detail: string;
  }[] = [
    {
      id: "codex",
      name: "Codex (ChatGPT)",
      what: "Agent engine that uses your ChatGPT subscription.",
      group: "Agent engines",
      connected: codexConnected,
      status:
        codexLogin?.state === "login_required"
          ? "Login required"
          : codexConnected
            ? "Connected"
            : "Not connected",
      detail:
        codexLogin?.state === "in_use"
          ? `In use by Work ${codexLogin.workId ?? ""}`
          : codexConnected
            ? "Login active"
            : "",
    },
    {
      id: "claude",
      name: "Claude Code",
      what: "Agent engine that uses your Claude subscription.",
      group: "Agent engines",
      connected: claude.configured,
      status: claude.configured ? "Connected" : "Not connected",
      detail: claude.configured
        ? claude.source === "stored"
          ? "Token saved from this page"
          : "Token from the server environment"
        : "",
    },
    {
      id: "github",
      name: "GitHub",
      what: "Clone, push and open pull requests as the GitHub App.",
      group: "Code and tickets",
      connected: !!github?.configured,
      status: github?.configured ? "Connected" : "Not connected",
      detail: github?.configured ? (github.slug ?? "App configured") : "",
    },
    {
      id: "linear",
      name: "Linear",
      what: "Tickets that start Works and receive their updates.",
      group: "Code and tickets",
      connected: linear.length > 0,
      status: linear.length
        ? "Connected"
        : linearConfig?.configured
          ? "Not installed"
          : "Not connected",
      detail: linear.join(", "),
    },
  ];
  const current = rows.find((row) => row.id === open);
  const reach = open ? Math.max(derived, view) : 0;
  const next = () => setView(view + 1);

  return (
    <>
      <PageHeader
        title="Integrations"
        description="The services Overlord uses: the agent engines (Codex, Claude Code), GitHub for code and Linear for tickets. Credentials stay on the server and are never shown."
      />
      {error && <Notice tone="error">{error}</Notice>}
      {message && <Notice tone="success">{message}</Notice>}
      {!current && (
        <>
          {["Agent engines", "Code and tickets"].map((group) => (
            <section className="panel" key={group}>
              <h2>{group}</h2>
              {rows
                .filter((row) => row.group === group)
                .map((row) => (
                  <div className="integration-row" key={row.id}>
                    <div>
                      <strong>{row.name}</strong>
                      <small>{row.what}</small>
                      {row.detail && <small className="mono">{row.detail}</small>}
                    </div>
                    <Badge value={row.status} />
                    <button
                      className={row.connected ? "button" : "button button-primary"}
                      onClick={() => setOpen(row.id)}
                    >
                      {row.connected ? "Manage" : "Connect"}
                    </button>
                  </div>
                ))}
            </section>
          ))}
          <p className="helper">
            Slack and generic webhooks are managed under{" "}
            <a href="/app/settings?tab=triggers">Triggers</a>.
          </p>
        </>
      )}
      {current && open && (
        <Panel
          title={current.name}
          action={
            <button className="button" onClick={() => setOpen(null)}>
              <ArrowLeft size={15} /> All integrations
            </button>
          }
        >
          <Timeline
            labels={flows[open].labels}
            current={view}
            canSelect={(index) => index <= reach}
            onSelect={setView}
          />
          <div className="flow-body">
            {open === "codex" && view === 0 && (
              <>
                <h2>Start the login</h2>
                <p>
                  Overlord uses your ChatGPT subscription. The login is shared across Overlord
                  workspaces, and Codex Works run one at a time.
                </p>
                {codexLogin?.state === "login_required" && (
                  <Notice tone="error">
                    The saved login is no longer valid: start it again to renew it.
                  </Notice>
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
                  {job?.state === "running" && <small>Waiting for the code…</small>}
                </div>
              </>
            )}
            {open === "codex" && view === 1 && (
              <>
                <h2>Enter the code</h2>
                <p>Open the Codex page, sign in and type this one-time code.</p>
                {job?.deviceCode && job.state === "running" && (
                  <div className="device-code">
                    <code>{job.deviceCode}</code>
                    <button
                      className="button"
                      aria-label="Copy code"
                      onClick={() => void navigator.clipboard.writeText(job.deviceCode!)}
                    >
                      <Copy size={16} />
                    </button>
                  </div>
                )}
                <div className="actions-row">
                  <a
                    className="button button-primary"
                    href="https://auth.openai.com/codex/device"
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    Open Codex page <ExternalLink size={14} />
                  </a>
                  {job?.state === "running" && (
                    <button
                      className="button"
                      onClick={() =>
                        void perform(async () => api("/setup/job", { method: "DELETE" }))
                      }
                    >
                      Stop
                    </button>
                  )}
                </div>
                {job && (
                  <details className="subsection">
                    <summary>CLI output</summary>
                    <pre>{job.output}</pre>
                  </details>
                )}
              </>
            )}
            {open === "codex" && view === 2 && (
              <>
                <h2>Connected</h2>
                <p className="connected-line">
                  <CheckCircle2 size={17} />{" "}
                  {codexLogin?.state === "in_use"
                    ? `In use by Work ${codexLogin.workId ?? ""}. Other Codex Works stay queued.`
                    : "Login active: free for the next execution."}
                </p>
                <div className="actions-row">
                  <button
                    className="button"
                    disabled={busy || job?.state === "running"}
                    onClick={() =>
                      void perform(async () => {
                        await api("/setup/login/codex", { method: "POST" });
                        setMessage("Login started. Wait for the device code.");
                      })
                    }
                  >
                    Renew login
                  </button>
                </div>
              </>
            )}
            {open === "claude" && view === 0 && (
              <>
                <h2>Create a token</h2>
                <p>Overlord uses your Claude subscription through a long-lived token.</p>
                <ol className="plain-steps">
                  <li>On your computer, install Claude Code and sign in with your account.</li>
                  <li>
                    Run <code>claude setup-token</code> in a terminal: it prints the token.
                  </li>
                  <li>Copy it, then continue.</li>
                </ol>
                {claude.remedy && <p className="helper">{claude.remedy}</p>}
                <div className="actions-row">
                  <button className="button button-primary" onClick={next}>
                    I have the token
                  </button>
                </div>
              </>
            )}
            {open === "claude" && view === 1 && (
              <>
                <h2>Paste it</h2>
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
                      autoFocus
                      value={claudeSecret}
                      onChange={(event) => setClaudeSecret(event.target.value)}
                      required
                    />
                  </label>
                  <div className="form-actions">
                    <button className="button button-primary" disabled={busy}>
                      Save credential
                    </button>
                  </div>
                </form>
              </>
            )}
            {open === "claude" && view === 2 && (
              <>
                <h2>Connected</h2>
                <p className="connected-line">
                  <CheckCircle2 size={17} /> Subscription token ·{" "}
                  {claude.source === "stored"
                    ? "saved from this page"
                    : "read from the server environment"}
                </p>
                <p className="helper">
                  A token saved here takes precedence over <code>CLAUDE_CODE_OAUTH_TOKEN</code> in
                  the server environment. To use it, choose the Claude Code engine under{" "}
                  <a href="/app/agents">Agents</a>.
                </p>
                <div className="actions-row">
                  <button className="button" onClick={() => setView(1)}>
                    Replace the token
                  </button>
                  {claude.source === "stored" && (
                    <button
                      className="button"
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
              </>
            )}
            {open === "github" && view === 0 && (
              <>
                <h2>Create the app</h2>
                <p>
                  Cloning, push and pull requests use a GitHub App identity inside the containers.
                  Overlord creates it for you on GitHub.
                </p>
                <div className="form-grid">
                  <label>
                    App name
                    <input
                      value={githubName}
                      onChange={(event) => setGithubName(event.target.value)}
                    />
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
                      <input
                        value={appId}
                        onChange={(event) => setAppId(event.target.value)}
                        required
                      />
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
                    <button className="button" disabled={busy}>
                      Connect app
                    </button>
                  </form>
                </details>
              </>
            )}
            {open === "github" && view === 1 && (
              <>
                <h2>Install on repositories</h2>
                <p>
                  Choose on GitHub which repositories the app may reach, then check that Overlord
                  can see them.
                </p>
                <div className="actions-row">
                  <button
                    className="button button-primary"
                    onClick={() => void openUrl("/github/app/install-url")}
                  >
                    Install on repositories <ExternalLink size={15} />
                  </button>
                  <button
                    className="button"
                    onClick={() =>
                      void perform(async () => setGithubProjects(await api("/github/app/projects")))
                    }
                  >
                    Check access <RefreshCw size={14} />
                  </button>
                </div>
                {githubProjects.map((project) => (
                  <p className="status-row" key={project.id}>
                    {project.installed ? <CheckCircle2 size={16} /> : <Unplug size={16} />}{" "}
                    {project.id} · {project.installed ? "access verified" : project.error}
                  </p>
                ))}
              </>
            )}
            {open === "github" && view === 2 && (
              <>
                <h2>Connected</h2>
                <p className="connected-line">
                  <CheckCircle2 size={17} /> {github?.slug ?? "App configured"}
                </p>
                {githubProjects.map((project) => (
                  <p className="status-row" key={project.id}>
                    <CheckCircle2 size={16} /> {project.id} · access verified
                  </p>
                ))}
                <div className="actions-row">
                  <button
                    className="button"
                    onClick={() => void openUrl("/github/app/install-url")}
                  >
                    Install on more repositories <ExternalLink size={15} />
                  </button>
                  <button
                    className="button"
                    onClick={() =>
                      void perform(async () => setGithubProjects(await api("/github/app/projects")))
                    }
                  >
                    Check access <RefreshCw size={14} />
                  </button>
                </div>
              </>
            )}
            {open === "linear" && view === 0 && (
              <>
                <h2>Public address</h2>
                <p>
                  Linear must reach Overlord to send events. Enter the public HTTPS address of this
                  server, the one you open the console at. Only the address is used: a path after it
                  is ignored, and https:// is added if you leave it out.
                </p>
                <label>
                  Public HTTPS URL
                  <input
                    type="url"
                    autoFocus
                    value={publicUrl}
                    onChange={(event) => setPublicUrl(event.target.value)}
                    placeholder="https://overlord.example.com"
                  />
                </label>
                <div className="actions-row">
                  <button
                    className="button button-primary"
                    disabled={!publicUrl.trim()}
                    onClick={next}
                  >
                    Next
                  </button>
                </div>
              </>
            )}
            {open === "linear" && view === 1 && (
              <>
                <h2>Create the app</h2>
                <p>
                  Overlord opens Linear with the app already filled in. Create it there, then copy
                  its client ID, client secret and webhook signing secret.
                </p>
                <div className="actions-row">
                  <button className="button button-primary" onClick={() => void createLinearApp()}>
                    Create the Linear app <ExternalLink size={15} />
                  </button>
                  <button className="button" onClick={next}>
                    I created it
                  </button>
                </div>
              </>
            )}
            {open === "linear" && view === 2 && (
              <>
                <h2>Paste the credentials</h2>
                <form
                  className="form-grid"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void perform(async () => {
                      await api("/linear/config", {
                        method: "POST",
                        body: JSON.stringify({ publicUrl, clientId, clientSecret, webhookSecret }),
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
                        linearConfig?.hasClientSecret
                          ? "Already configured: re-enter to update"
                          : ""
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
                          ? "Already configured: re-enter to update"
                          : ""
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
              </>
            )}
            {open === "linear" && view === 3 && (
              <>
                <h2>Install in your workspace</h2>
                <p>Authorize the app in the Linear workspace whose issues should start Works.</p>
                <div className="actions-row">
                  <button
                    className="button button-primary"
                    disabled={!linearConfig?.configured}
                    onClick={() => void openUrl("/linear/install-url")}
                  >
                    Connect workspace <ExternalLink size={15} />
                  </button>
                </div>
              </>
            )}
            {open === "linear" && view === 4 && (
              <>
                <h2>Connected</h2>
                <p className="connected-line">
                  <CheckCircle2 size={17} /> {linear.join(", ")}
                </p>
                <p className="helper">
                  Model and reasoning are chosen under <a href="/app/agents">Agents</a>. Events and
                  assignments are configured under <a href="/app/settings?tab=triggers">Triggers</a>
                  .
                </p>
                <div className="actions-row">
                  <button className="button" onClick={() => void openUrl("/linear/install-url")}>
                    Connect another workspace <ExternalLink size={15} />
                  </button>
                </div>
              </>
            )}
          </div>
        </Panel>
      )}
    </>
  );
}
