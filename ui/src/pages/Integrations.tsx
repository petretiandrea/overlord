import { useEffect, useState, type ReactNode } from "react";
import { ArrowLeft, CheckCircle2, Copy, ExternalLink, RefreshCw, Unplug } from "lucide-react";
import { api } from "../api";
import { Badge, Notice, PageHeader, Panel, Timeline } from "../components";
import {
  deviceCodeSteps,
  githubSteps,
  linearSteps,
  tokenSteps,
  type IntegrationSteps,
} from "../integrationSteps";
import { engineNames, fetchRuntimes, type Runtime } from "../runtimes";

interface LoginJob {
  runtime: string;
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

interface GitHubWebhook {
  configured: boolean;
  secret: "environment" | "console" | null;
  expectedUrl: string | null;
  requiredEvents: string[];
  hook: { url: string; contentType: string } | null;
  events: string[];
  missingEvents: string[];
  settingsUrl: string | null;
  deliveries: {
    event: string;
    action: string | null;
    statusCode: number;
    status: string;
    deliveredAt: string;
  }[];
  error?: string;
}

/**
 * Failed checks and reviews on Overlord's pull requests come back to their Work (ADR 0021) only
 * through the GitHub App's webhook. Read from GitHub on demand, never on the page's 3 s refresh.
 */
function GitHubFeedback() {
  const [state, setState] = useState<GitHubWebhook | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const origin = window.location.origin;
  async function load() {
    setError("");
    try {
      setState(
        await api<GitHubWebhook>(`/github/app/webhook?origin=${encodeURIComponent(origin)}`),
      );
    } catch (reason) {
      setError(String(reason));
    }
  }
  useEffect(() => {
    void load();
  }, []);
  async function connect() {
    setBusy(true);
    setError("");
    try {
      await api("/github/app/webhook", { method: "POST", body: JSON.stringify({ origin }) });
      await load();
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusy(false);
    }
  }
  const addressOk = !!state?.hook?.url && state.hook.url === state.expectedUrl;
  const eventsOk = !!state && state.missingEvents.length === 0;
  const delivered = state?.deliveries.find((delivery) => delivery.event !== "ping");
  const on = !!state?.secret && addressOk && eventsOk;
  const codes = (list: readonly string[]) =>
    list.map((item, index) => (
      <span key={item}>
        {index > 0 && " "}
        <code>{item}</code>
      </span>
    ));
  const row = (ok: boolean, text: ReactNode) => (
    <p className="status-row">
      {ok ? <CheckCircle2 size={16} /> : <Unplug size={16} />} {text}
    </p>
  );
  return (
    <section className="feedback-section">
      <h3>Pull request feedback {state && <Badge value={on ? "enabled" : "disabled"} />}</h3>
      <p>
        Failed checks and reviews on the pull requests Overlord opens come back to their Work and
        start a correction. While it is on, agents end their turn once the pull request is open
        instead of watching CI. GitHub delivers them through the app&apos;s webhook.
      </p>
      {error && <Notice tone="error">{error}</Notice>}
      {state?.error && <Notice tone="error">GitHub: {state.error}</Notice>}
      {state && (
        <>
          {row(
            !!state.secret,
            state.secret === "environment"
              ? "Webhook secret · from GITHUB_WEBHOOK_SECRET"
              : state.secret === "console"
                ? "Webhook secret · saved with the app"
                : "Webhook secret · not set",
          )}
          {row(
            addressOk,
            <>
              Address on GitHub · <code>{state.hook?.url || "none"}</code>
              {!addressOk && state.expectedUrl && (
                <>
                  {" "}
                  (expected <code>{state.expectedUrl}</code>)
                </>
              )}
            </>,
          )}
          {row(
            eventsOk,
            eventsOk ? (
              <>Events · {codes(state.requiredEvents)}</>
            ) : (
              <>Events missing on GitHub · {codes(state.missingEvents)}</>
            ),
          )}
          {row(
            !!delivered && delivered.statusCode >= 200 && delivered.statusCode < 300,
            delivered ? (
              <>
                Last delivery · {delivered.event}
                {delivered.action ? `.${delivered.action}` : ""} ·{" "}
                {delivered.statusCode || delivered.status} ·{" "}
                {new Date(delivered.deliveredAt).toLocaleString()}
              </>
            ) : (
              "Last delivery · none yet"
            ),
          )}
          <p className="helper">
            Set up webhook sets the address and the secret on GitHub. GitHub keeps Active and the
            events on the app&apos;s settings page: under Webhook tick Active, and under Permissions
            &amp; events subscribe to the events listed above.
          </p>
        </>
      )}
      <div className="actions-row">
        <button
          className="button button-primary"
          disabled={busy || !state?.configured}
          onClick={() => void connect()}
        >
          Set up webhook
        </button>
        {state?.settingsUrl && (
          <a className="button" href={state.settingsUrl} target="_blank" rel="noreferrer">
            App settings on GitHub <ExternalLink size={15} />
          </a>
        )}
        <button className="button" disabled={busy} onClick={() => void load()}>
          Check again <RefreshCw size={14} />
        </button>
      </div>
    </section>
  );
}

/** Text between backticks is shown as code. */
const withCode = (text: string) =>
  text.split("`").map((part, index) => (index % 2 ? <code key={index}>{part}</code> : part));

export function IntegrationsPage() {
  const [runtimes, setRuntimes] = useState<Runtime[]>([]);
  const [token, setToken] = useState("");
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
      const [engines, loginJob, githubState, linearState, config] = await Promise.all([
        fetchRuntimes(),
        api<LoginJob | null>("/runtime-login"),
        api<{ configured: boolean; slug?: string }>("/github/app/status"),
        api<{ organizations: string[] }>("/linear/status").catch(() => ({ organizations: [] })),
        api<LinearConfig>("/linear/config"),
      ]);
      setRuntimes(engines);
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

  // Engine flows are keyed by runtime id, prefixed so they cannot collide with the other integrations.
  const [open, setOpen] = useState<string | null>(null);
  const [view, setView] = useState(0);
  const engineFlow = (runtime: Runtime) => `engine:${runtime.id}`;
  const jobOf = (runtime: Runtime) => (job?.runtime === runtime.id ? job : null);
  const flows: Record<string, IntegrationSteps> = {
    ...Object.fromEntries(
      runtimes.map((runtime) => [
        engineFlow(runtime),
        runtime.login.kind === "token"
          ? tokenSteps({ connected: runtime.status.connected })
          : deviceCodeSteps({
              connected: runtime.status.connected,
              loginRunning: jobOf(runtime)?.state === "running",
              codeShown: !!jobOf(runtime)?.deviceCode,
            }),
      ]),
    ),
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
    id: string;
    name: string;
    what: string;
    group: string;
    connected: boolean;
    status: string;
    detail: string;
  }[] = [
    ...runtimes.map((runtime) => {
      const { connected, loginRequired, workId, detail } = runtime.status;
      return {
        id: engineFlow(runtime),
        name: runtime.name,
        what: `Agent engine that uses your ${runtime.subscription}.`,
        group: "Agent engines",
        connected,
        status: loginRequired ? "Login required" : connected ? "Connected" : "Not connected",
        detail: workId ? `In use by Work ${workId}` : (detail ?? ""),
      };
    }),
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
  const engine = runtimes.find((runtime) => engineFlow(runtime) === open);
  const engineJob = engine ? jobOf(engine) : null;
  const startLogin = (runtime: Runtime) =>
    perform(async () => {
      await api(`/runtimes/${runtime.id}/login`, { method: "POST" });
      setMessage("Login started. Wait for the device code.");
    });
  const reach = open ? Math.max(derived, view) : 0;
  const next = () => setView(view + 1);

  return (
    <>
      <PageHeader
        title="Integrations"
        description={`The services Overlord uses: the agent engines (${engineNames(runtimes, "and")}), GitHub for code and Linear for tickets. Credentials stay on the server and are never shown.`}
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
            {engine?.login.kind === "device-code" && view === 0 && (
              <>
                <h2>Start the login</h2>
                <p>
                  Overlord uses your {engine.subscription}. The login is shared across Overlord
                  workspaces
                  {engine.loginConcurrency === 1
                    ? `, and ${engine.name} Works run one at a time.`
                    : "."}
                </p>
                {engine.status.loginRequired && (
                  <Notice tone="error">
                    The saved login is no longer valid: start it again to renew it.
                  </Notice>
                )}
                <div className="actions-row">
                  <button
                    className="button button-primary"
                    disabled={busy || job?.state === "running"}
                    onClick={() => void startLogin(engine)}
                  >
                    Connect {engine.name}
                  </button>
                  {engineJob?.state === "running" && <small>Waiting for the code…</small>}
                </div>
              </>
            )}
            {engine?.login.kind === "device-code" && view === 1 && (
              <>
                <h2>Enter the code</h2>
                <p>Open the {engine.name} page, sign in and type this one-time code.</p>
                {engineJob?.deviceCode && engineJob.state === "running" && (
                  <div className="device-code">
                    <code>{engineJob.deviceCode}</code>
                    <button
                      className="button"
                      aria-label="Copy code"
                      onClick={() => void navigator.clipboard.writeText(engineJob.deviceCode!)}
                    >
                      <Copy size={16} />
                    </button>
                  </div>
                )}
                <div className="actions-row">
                  <a
                    className="button button-primary"
                    href={engine.login.url}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    Open {engine.name} page <ExternalLink size={14} />
                  </a>
                  {engineJob?.state === "running" && (
                    <button
                      className="button"
                      onClick={() =>
                        void perform(async () => api("/runtime-login", { method: "DELETE" }))
                      }
                    >
                      Stop
                    </button>
                  )}
                </div>
                {engineJob && (
                  <details className="subsection">
                    <summary>CLI output</summary>
                    <pre>{engineJob.output}</pre>
                  </details>
                )}
              </>
            )}
            {engine?.login.kind === "device-code" && view === 2 && (
              <>
                <h2>Connected</h2>
                <p className="connected-line">
                  <CheckCircle2 size={17} />{" "}
                  {engine.status.workId
                    ? `In use by Work ${engine.status.workId}. Other ${engine.name} Works stay queued.`
                    : "Login active: free for the next execution."}
                </p>
                <div className="actions-row">
                  <button
                    className="button"
                    disabled={busy || job?.state === "running"}
                    onClick={() => void startLogin(engine)}
                  >
                    Renew login
                  </button>
                </div>
              </>
            )}
            {engine?.login.kind === "token" && view === 0 && (
              <>
                <h2>Create a token</h2>
                <p>Overlord uses your {engine.subscription} through a long-lived token.</p>
                <ol className="plain-steps">
                  {engine.login.steps.map((step) => (
                    <li key={step}>{withCode(step)}</li>
                  ))}
                </ol>
                {engine.status.remedy && <p className="helper">{engine.status.remedy}</p>}
                <div className="actions-row">
                  <button className="button button-primary" onClick={next}>
                    I have the token
                  </button>
                </div>
              </>
            )}
            {engine?.login.kind === "token" && view === 1 && (
              <>
                <h2>Paste it</h2>
                <form
                  className="form-grid"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void perform(async () => {
                      await api(`/runtimes/${engine.id}/credentials`, {
                        method: "PUT",
                        body: JSON.stringify({ value: token }),
                      });
                      setToken("");
                      setMessage(`${engine.name} credential saved.`);
                    });
                  }}
                >
                  <label>
                    Token
                    <input
                      type="password"
                      autoComplete="off"
                      autoFocus
                      value={token}
                      onChange={(event) => setToken(event.target.value)}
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
            {engine?.login.kind === "token" && view === 2 && (
              <>
                <h2>Connected</h2>
                <p className="connected-line">
                  <CheckCircle2 size={17} /> Subscription token
                  {engine.status.detail ? ` · ${engine.status.detail}` : ""}
                </p>
                <p className="helper">
                  A token saved here takes precedence over one in the server environment. To use it,
                  choose the {engine.name} engine under <a href="/app/agents">Agents</a>.
                </p>
                <div className="actions-row">
                  <button className="button" onClick={() => setView(1)}>
                    Replace the token
                  </button>
                  <button
                    className="button"
                    disabled={busy}
                    onClick={() =>
                      void perform(async () => {
                        await api(`/runtimes/${engine.id}/credentials`, { method: "DELETE" });
                        setMessage("Credential removed.");
                      })
                    }
                  >
                    Remove
                  </button>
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
                <GitHubFeedback />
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
