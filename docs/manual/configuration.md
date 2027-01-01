# Configuration

Overlord is configured in three layers. Most of what you will change lives in the first one.

```mermaid
flowchart TB
  subgraph L1["1. Settings: console and /settings API"]
    S1[Agents, Teams, Intake rules]
    S2[Environments and backends]
    S3[Execution limits, GitHub permissions,<br/>webhooks, schedules, retention]
  end
  subgraph L2["2. Integrations: console"]
    I1[Codex and Claude logins]
    I2[GitHub App, Linear app, Slack]
  end
  subgraph L3["3. Process: environment variables, Helm values"]
    P1[Admin token, data directory, ports]
    P2[SSO, drain, secrets of external services]
    P3["Kubernetes: namespaces, resources, network"]
  end
  L3 --> CTRL[Controller]
  L2 --> CTRL
  L1 --> CTRL
  CTRL --> DB[(Database)]
  L1 -. stored in .-> DB
```

## 1. Settings

Everything under **Agents**, **Teams**, **Integrations** and **Settings** in the console is stored in the
controller's database and versioned: every save records who changed what, visible in Settings → History, and
concurrent edits are refused rather than overwritten ([ADR 0023](../adr/0023-impostazioni-nel-database.md)).

- **Applies live.** A saved change applies to the next execution, to Works already open too, with no restart. An
  execution already running keeps what it started with.
- **Except a few sections** read only at start (today: which local backends are switched on). The console says
  when a restart is pending.
- **First start.** When the database is empty, the controller imports a seed file once
  (`/etc/overlord/orchestration.json`, or `OVERLORD_ORCHESTRATION_SEED`). Compose ships one in `deploy/`; the Helm
  chart generates it from its values (`orchestration.config` is merged over it). After that, the seed is ignored:
  change settings from the console or the API.
- **API.** `GET /settings` reads them; `PUT /settings/{section}` writes one section, with the revision you read
  ([API](api.md#controller-settings-admin-token)).

| Section                 | In the console                              | What it holds                                                        |
| ----------------------- | ------------------------------------------- | -------------------------------------------------------------------- |
| `agents`                | Agents                                      | The registry: engine, model, instructions, skills, tools             |
| `profiles`              | Teams                                       | How Works run: coordinator, allowed agents, autonomy, budget          |
| `intakeRules`           | Settings → Triggers                         | Which requests start a Work, and with which Team                      |
| `environments`          | Settings → Environments                     | Backend, network, capabilities and blueprint of each environment    |
| `workspaces`            | Settings → Environments                     | File spaces of the Works and the backend that hosts them             |
| `integrations`          | Integrations                                | Which events of which provider are subscribed and start Works       |
| `execution`             | Settings → Limits and backends, Security, Triggers (automations) | Limits, retries, GitHub permissions, channels, webhooks, schedules, budget |
| `backends`, `sshBackends` | Settings → Limits and backends          | Local backends on or off; remote Docker machines over SSH            |
| `environmentManagement`, `workspaceRetention`, `dataRetention` | Settings → Limits and backends | Environment lifecycle, when Workspaces are archived and released, how long history is kept |
| `outboundIntegrations`  | Settings → Limits and backends              | Where replies can be sent                                            |

Every field, with its type, default and limits: **[Settings reference](reference/settings.md)**.

Teams (Profiles) are edited under Teams; their fields are described in [Teams and intake](teams-and-intake.md).

## 2. Integrations and logins

Credentials are entered in **Integrations** and saved as files in the data directory (mode `0600`), never in the
database, the settings or any API response. [Credentials](credentials.md) explains each one: the Codex login, the
Claude Code token, the GitHub App, the Linear app, Slack and single sign-on.

## 3. Process: environment variables

These are read once, when the controller starts. Compose reads them from `.env`; the Helm chart puts the secret ones
in the Secret named by `secrets.existingSecret` and the rest in a ConfigMap.

| Variable                           | Default                  | Meaning                                                                                  |
| ---------------------------------- | ------------------------ | ---------------------------------------------------------------------------------------- |
| `OVERLORD_API_TOKEN`               | required                 | Admin token for the console and the API                                                  |
| `OVERLORD_METRICS_TOKEN`           | unset                    | A second token that opens only `/metrics`                                                |
| `OVERLORD_DATA_DIR`                | `.overlord` (`/overlord/data` in the image) | Databases, secrets, Workspaces of local backends                   |
| `HOST`, `PORT`                     | `127.0.0.1`, `3000` (`0.0.0.0` in the image) | Main listener: console, API, webhooks                            |
| `OVERLORD_EXECUTION_PORT`          | unset: same as `PORT`    | A separate listener for the execution endpoint (the chart sets 8081)                     |
| `OVERLORD_EXECUTION_HOST`          | `HOST`                   | Address of that listener                                                                 |
| `OVERLORD_EXECUTION_TOOLS_URL`     | set by the entrypoint and the chart | URL agents use to reach the execution endpoint                                |
| `OVERLORD_SHUTDOWN_DRAIN_SECONDS`  | `0`                      | On SIGTERM, how long to wait for running executions before stopping them (chart: `upgrade.drainTimeout`) |
| `OVERLORD_ORCHESTRATION_SEED`      | `/etc/overlord/orchestration.json` | Settings imported on the first start                                           |
| `OVERLORD_RUNTIME_MODE`            | unset                    | `remote`: drive a separate Docker daemon (Compose), with `DOCKER_HOST`, `DOCKER_TLS_VERIFY=1`, `DOCKER_CERT_PATH` |
| `OVERLORD_CODEX_AUTH_FILE`         | in the data directory    | A Codex `auth.json` to start from (Compose mounts one read-only)                        |
| `OVERLORD_SSH_KEY`, `OVERLORD_SSH_KEY_SOURCE`, `OVERLORD_SSH_KNOWN_HOSTS` | unset | Key and known hosts for SSH backends (see [Docker Compose](install-compose.md#ssh)) |
| `OVERLORD_OIDC_*`                  | unset                    | Single sign-on for the console ([Credentials](credentials.md#console-sign-in-with-openid-connect)) |
| `CLAUDE_CODE_OAUTH_TOKEN`          | unset                    | Claude Code login, when not pasted in Integrations (the pasted one wins)                |
| `GITHUB_WEBHOOK_SECRET`            | unset                    | Secret of the GitHub webhook, when not saved from the console (this one wins)           |
| `SLACK_BOT_TOKEN`, `SLACK_SIGNING_SECRET` | unset             | Slack bot token and request signing secret                                              |
| `<secretEnv>` of a webhook source  | —                        | Each generic webhook names the variable holding its HMAC secret                         |

## 4. Kubernetes: Helm values

On Kubernetes the chart also sets what the controller cannot change at runtime: the agents namespace, default Pod
resources, the workspace volumes, NetworkPolicies, monitoring and the drain. See
[Kubernetes](install-kubernetes.md) for how to use them, and the **[Helm values reference](reference/helm-values.md)**
for every value with its default.
