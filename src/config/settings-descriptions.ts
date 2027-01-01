/**
 * What each settings field means, for the generated reference (docs/manual/reference/settings.md).
 * `test/settings-reference.test.ts` fails when a field of the schema has no entry here, or an entry names a
 * field that no longer exists, so a new setting cannot ship undocumented.
 */
export const sectionDescriptions: Record<string, string> = {
  integrations:
    "Which events of each provider are subscribed, and which of them start a Work. Providers register their own entry when you connect them in Integrations.",
  agents:
    "The agent registry. Edited under Agents; each save is a new version, and Works keep the version they started with.",
  workspaces: "File spaces for the Works. Each Work gets its own folder or volume.",
  environments:
    "Where agents run: a backend, a network mode, capabilities and a blueprint. Edited under Settings → Environments.",
  profiles:
    "Teams: how a Work runs. Edited under Teams and owned by the Team store; see Teams and intake for their fields.",
  intakeRules: "Which requests start a Work and with which Team. Edited under Settings → Triggers.",
  environmentManagement: "The lifecycle of environments.",
  workspaceRetention:
    "When the Workspaces of closed Works are archived and released, so storage does not fill up (ADR 0025).",
  dataRetention:
    "How long old history, unused blueprint images and cache volumes are kept. What it deletes does not come back (ADR 0036).",
  backends:
    "The local execution backends. One switched off is not registered, so it is never used or inventoried. Read at start: a change waits for a restart.",
  sshBackends: "Remote machines running Docker, reached over SSH.",
  execution:
    "How executions run: limits, retries, what agents may use, GitHub permissions, the channels, webhooks and schedules that start Works, and the budget.",
  outboundIntegrations:
    "Destinations replies can be sent to; the rest of each entry is defined by its provider.",
};

export const fieldDescriptions: Record<string, string> = {
  "integrations[].id":
    "Identifier of the integration, referenced by Intake rules (`integrationId`).",
  "integrations[].provider": "Id of the provider it belongs to, as registered by its package.",
  "integrations[].eventTypes": "Event types received from the provider.",
  "integrations[].createWorkOn":
    "Which of the subscribed event types create a Work; the others only continue existing Works.",
  "integrations[].answerInPlace":
    "Answer requests where they were made (a comment, a thread reply), unless the Team says otherwise.",

  "agents[].id": "Stable identifier of the agent.",
  "agents[].name": "Name shown in the console.",
  "agents[].enabled": "A disabled agent receives no new Works.",
  "agents[].version": "Version of this definition; each save adds one.",
  "agents[].runtime": "The engine: `codex` or `claude` (the registered agent runtimes).",
  "agents[].instructionsRef": "Where its instructions are stored (the registry revision).",
  "agents[].capabilities":
    "What the agent needs from its environment (for example `exec`, `browser`).",
  "agents[].settings": "Engine settings such as the model and the reasoning effort.",

  "workspaces[].id": "Identifier of the file space, chosen by environments and Works.",
  "workspaces[].version": "Version of this definition.",
  "workspaces[].isolation": "Always one Workspace per Work.",
  "workspaces[].provider":
    "Which backend's storage hosts it (local folders, an SSH machine, Kubernetes PVCs).",

  "environments[].id": "Identifier of the environment, named by Teams and manual starts.",
  "environments[].version": "Version of this definition; a Work keeps the one it started with.",
  "environments[].backend":
    "Key of the execution backend that hosts it (`docker`, `kubernetes`, an SSH backend).",
  "environments[].capabilities":
    "What the environment offers: `exec` (required by agents), `browser` (Playwright MCP).",
  "environments[].configuration":
    "Backend-specific options, for example `user` on Docker. Kubernetes accepts none.",
  "environments[].blueprint":
    "The recipe of the image: base, installation, setup and verification.",
  "environments[].blueprint.base":
    "Starting image. It must contain `git`, `gh`, `node` and the agent CLI; the agent image does. On Kubernetes any tag of the agent image follows the running release.",
  "environments[].blueprint.initialize":
    "Shell commands run as root with network when the image is built (system packages, runtimes). Rejected on Kubernetes, which never builds images.",
  "environments[].blueprint.setup":
    "Commands run once per checkout and per revision of the commands, right after the repository is checked out, and again before every verification.",
  "environments[].blueprint.verify":
    "Commands Overlord runs itself on a fresh clone of `HEAD` when the agent asks for verification; the result and the commit are recorded on the Work.",
  "environments[].blueprint.timeoutMs": "Timeout of each setup and verification command.",
  "environments[].blueprint.env": "Non-secret variables set for every command.",
  "environments[].blueprint.cache":
    "A persistent `/cache` volume shared by Works on the same image, with npm, pip, uv, go, cargo, gradle and maven pointed at it.",
  "environments[].blueprint.cpus":
    "CPU limit of the environment (default 2, or the chart's `agents.resources`).",
  "environments[].blueprint.memory":
    "Memory limit, for example `4g` (default 4g, or the chart's `agents.resources`).",
  "environments[].blueprint.maxAgeHours":
    "Rebuild the image when older than this (default 168). Rejected on Kubernetes.",
  "environments[].network":
    "`isolated`: no network at all. `egress`: internet and the controller's execution endpoint. Without it, `isolated`.",

  "intakeRules[].id": "Identifier of the rule.",
  "intakeRules[].enabled": "A disabled rule matches nothing.",
  "intakeRules[].integrationId":
    "The integration it listens to, for example a Linear organisation, `webhook:<id>` or `schedule:<id>`.",
  "intakeRules[].match":
    "What the request must match; an empty match covers the whole integration.",
  "intakeRules[].match.project": "Only requests from this project (wins over `team`).",
  "intakeRules[].match.team": "Only requests from this team.",
  "intakeRules[].match.attributes":
    "Attributes that must be equal, for example `trigger: linear.issue` or `trigger: linear.project-comment`.",
  "intakeRules[].priority": "Breaks ties between rules that match equally; the higher wins.",
  "intakeRules[].profileId": "The Team that runs the Works this rule starts.",
  "intakeRules[].repositoryHints": "Repositories the Work should start from.",
  "intakeRules[].version": "Version of the rule; each save adds one.",

  "environmentManagement.enabled":
    "Overlord creates, reuses and stops environments. Execution requires it.",

  "workspaceRetention.enabled": "Archive and release the Workspaces of closed Works.",
  "workspaceRetention.archiveAfterMs":
    "How long after a Work closes its Workspace is archived (default 2 days).",
  "workspaceRetention.releaseAfterMs":
    "How long after archiving the storage is released (default 7 days). A Work reopened later starts from empty files.",

  "dataRetention.enabled": "Delete old history, unused blueprint images and cache volumes.",
  "dataRetention.afterMs": "What is older than this goes (default 30 days).",

  "backends.docker": "Local Docker, or Docker in Docker under Compose.",
  "backends.docker.enabled": "Register the backend at the next start.",
  "backends.kubernetes": "Native Kubernetes Pods (configured by the Helm chart).",
  "backends.kubernetes.enabled": "Register the backend at the next start.",

  "sshBackends[].id": "Backend key, used by environments and the matching workspace provider.",
  "sshBackends[].destination": "`user@host` to connect to.",
  "sshBackends[].port": "SSH port.",
  "sshBackends[].identityFileEnv": "Environment variable with the path of the private key.",
  "sshBackends[].knownHostsFileEnv":
    "Environment variable with the path of the `known_hosts` file.",
  "sshBackends[].workspaceRoot": "Folder on the machine that holds the Workspaces.",
  "sshBackends[].dockerSocket": "Docker socket on the machine.",

  "execution.enabled":
    "Start new executions. Off holds new executions back, like a drain; running ones and deliveries go on.",
  "execution.maxConcurrent":
    "Executions running at once across the controller. On Kubernetes each is a Pod: keep it within what the cluster can schedule.",
  "execution.leaseMs":
    "Lease of a running execution, renewed while it runs; if it expires the attempt is considered lost.",
  "execution.runTimeoutMs": "An execution running longer than this is stopped.",
  "execution.resumableIdleMs":
    "How long an environment stays up after a run whose session can be resumed from the Workspace.",
  "execution.closeWaitingAfterMs":
    "A Work waiting this long with no input and nothing running is completed, so its Workspace can be freed. 0 never closes.",
  "execution.maxAttempts": "Attempts of a Task before it fails.",
  "execution.retryBaseMs": "Base of the exponential backoff between attempts.",
  "execution.contextMaxChars": "Size of the context Overlord puts in front of the agent.",
  "execution.allowNetworkEgress":
    "Allow environments with `egress` network. Off, they are refused.",
  "execution.detectToolchains":
    "Read the version files of the Work's repositories and add the Go or Python toolchain (default on).",
  "execution.allowedActions":
    "External actions agents may ask for ([Security](../security.md#what-agents-may-use) lists them).",
  "execution.allowedCredentials":
    "Credentials agents may receive ([Security](../security.md#what-agents-may-use) lists them).",
  "execution.maxFollowUps":
    "How many times PR feedback may reopen a Work, when its Team does not set `maxFeedbackCorrections`.",
  "execution.feedbackOwners":
    "GitHub logins whose PR reviews and comments start correction Tasks; empty means members of the repository.",
  "execution.github": "Permissions of the GitHub token agents receive.",
  "execution.github.permissions":
    "Permissions for every repository. The GitHub App must have them too, or no token is issued.",
  "execution.github.permissions.contents": "Read or push code.",
  "execution.github.permissions.pull_requests": "Read or open pull requests.",
  "execution.github.permissions.issues": "Read or comment on issues.",
  "execution.github.permissions.checks": "Read check results (`gh pr checks`).",
  "execution.github.permissions.statuses": "Read commit statuses.",
  "execution.github.permissions.actions": "Read workflow runs and their logs.",
  "execution.github.permissions.workflows":
    "Change files under `.github/workflows`. Grant it only to the repositories that need it.",
  "execution.github.repositories":
    "Per-repository permissions, keyed by `owner/name`; they replace the ones above for that repository.",
  "execution.github.repositories.<key>.contents": "As `permissions.contents`.",
  "execution.github.repositories.<key>.pull_requests": "As `permissions.pull_requests`.",
  "execution.github.repositories.<key>.issues": "As `permissions.issues`.",
  "execution.github.repositories.<key>.checks": "As `permissions.checks`.",
  "execution.github.repositories.<key>.statuses": "As `permissions.statuses`.",
  "execution.github.repositories.<key>.actions": "As `permissions.actions`.",
  "execution.github.repositories.<key>.workflows": "As `permissions.workflows`.",
  "execution.channels":
    "Chat and issue channels that may start Works, keyed by the id of their provider.",
  "execution.channels.<key>.reply": "Reply in the thread or issue the request came from.",
  "execution.channels.<key>.allowedUsers":
    "Users whose messages may start a Work; empty means nobody.",
  "execution.channels.<key>.allowedRepositories":
    "Repositories a request from this channel may name.",
  "execution.webhooks":
    "Signed webhooks from any service that start Works (see Webhooks and schedules).",
  "execution.webhooks[].id": "Source id; the service posts to `/webhooks/<id>`.",
  "execution.webhooks[].secretEnv": "Environment variable holding the HMAC secret.",
  "execution.webhooks[].signatureHeader": "Header carrying the hex HMAC-SHA256 of the body.",
  "execution.webhooks[].eventPath": "Payload path of the event name, checked against `events`.",
  "execution.webhooks[].events": "Accepted values at `eventPath`.",
  "execution.webhooks[].filters": "Conditions on the payload; all must hold.",
  "execution.webhooks[].filters[].path":
    "Payload path, such as `data.issue.level` or `items[0].id`.",
  "execution.webhooks[].filters[].equals": "The value must equal this.",
  "execution.webhooks[].filters[].notEquals": "The value must differ from this.",
  "execution.webhooks[].filters[].contains": "The value must contain this.",
  "execution.webhooks[].filters[].matches":
    "The value must match this regular expression (case-insensitive).",
  "execution.webhooks[].filters[].exists": "The path must exist (or not).",
  "execution.webhooks[].template":
    "Text of the request, with `{{path}}` placeholders from the payload.",
  "execution.webhooks[].idempotencyPath":
    "What identifies one event; without it, a hash of the body.",
  "execution.webhooks[].resourcePath":
    "What the event is about: the same value continues the same Work. Without it, every event starts a new Work.",
  "execution.webhooks[].reply": "Where the result is posted.",
  "execution.webhooks[].reply(slack).provider": "Reply on Slack.",
  "execution.webhooks[].reply(slack).channel": "Slack channel id.",
  "execution.webhooks[].reply(slack).thread":
    "Thread timestamp; without it, the top of the channel.",
  "execution.webhooks[].reply(github).provider": "Reply on a GitHub issue.",
  "execution.webhooks[].reply(github).repository": "Repository `owner/name`.",
  "execution.webhooks[].reply(github).issue": "Issue number.",
  "execution.webhooks[].timestampPath": "Payload path of the event time, used against replays.",
  "execution.webhooks[].toleranceSeconds": "Events older than this are discarded.",
  "execution.webhooks[].repositoryHints": "Repositories the Work should start from.",
  "execution.schedules": "Works started at fixed times (see Webhooks and schedules).",
  "execution.schedules[].id": "Schedule id; Intake rules match it as `schedule:<id>`.",
  "execution.schedules[].cron": "Five-field cron expression, always in UTC.",
  "execution.schedules[].prompt": "The request each run starts with.",
  "execution.schedules[].enabled": "Suspend the schedule without removing it.",
  "execution.schedules[].repositoryHints": "Repositories the Work should start from.",
  "execution.schedules[].reply": "Where the result is posted.",
  "execution.schedules[].reply(slack).provider": "Reply on Slack.",
  "execution.schedules[].reply(slack).channel": "Slack channel id.",
  "execution.schedules[].reply(slack).thread":
    "Thread timestamp; without it, the top of the channel.",
  "execution.schedules[].reply(github).provider": "Reply on a GitHub issue.",
  "execution.schedules[].reply(github).repository": "Repository `owner/name`.",
  "execution.schedules[].reply(github).issue": "Issue number.",
  "execution.budget":
    "Limits per Work, when its Team sets none; past one, the next execution is refused and the Work needs attention.",
  "execution.budget.maxTokens": "Tokens used by the Work's executions.",
  "execution.budget.maxCostUsd": "Cost in US dollars.",
  "execution.budget.maxExecutions": "Number of executions.",
  "execution.budget.maxMinutes": "Minutes of execution.",

  "outboundIntegrations[].id": "Identifier of the destination.",
  "outboundIntegrations[].provider":
    "Provider that delivers to it; its other fields are the provider's.",
};
