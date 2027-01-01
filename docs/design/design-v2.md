# Implemented design

This describes what runs today. Rationale is in the [ADRs](../adr/README.md);
[design v3](design-v3.md) is the design record of Tasks, autonomy and the registry, and the
[original design](../../overlord-design-v2.md) is historical. All starts, manual or external, go through the same
core, database and scheduler.

## Flow

1. The admin API, or an authenticated source (Linear, GitHub, Slack, webhook, schedule), records a durable entry.
2. The source's adapter converts it into a TriggerEvent. For external sources the most specific enabled
   **Intake rule** picks a **Profile** ("Team" in the console); a manual start names what it wants.
3. The Work pins its agent, workspace, environment and policies. The autonomy of the gated steps, the budget and
   the parallelism are read from the Profile's latest version while the Work runs.
4. The agent can write requirements and a plan of Tasks (`propose_requirements`, `edit_plan`). Each gated step
   follows its autonomy mode (`auto`, `approve`, `off`); the plan waits for approval by default.
5. ExecutionScheduler serializes the Work's own inputs and runs ready Tasks, in parallel where the workspace can
   be shared, within the global limit. WorkspaceManager prepares files, an ExecutionBackend (Docker, SSH,
   Kubernetes) prepares compute, an AgentRuntime (Codex, Claude Code) runs the agent.
6. A finished Task is merged into the Work's branch and verified. After the last one, a turn of the Work checks
   the combined result, pushes and opens the pull request. A Work with no plan does this within its own turns.
7. Feedback on the pull request from trusted senders and CI becomes correction Tasks. The outbox delivers the
   final reply to the source according to policy.

A Work identifies a stable external resource: organization/integration + issue, or project comment thread.
New Agent Sessions of the same issue continue the same Work. A manual start creates a manual resource.
A new explicit Agent Session reopens a completed or cancelled Work, keeping files and snapshot.
A new message in the same conversation resumes a closed, interrupted or failed Work, keeping files and context. There is no need to create a new Linear session. Deliveries prior to closing and duplicate webhooks do not restart work. After an error, a request left pending and new instructions are processed together in one turn.

During execution, intermediate public messages appear in the Work conversation and as Linear updates; the final reply is sent only once. The UI shows the latest actual activity and tool status, without exposing internal reasoning or tool arguments.
Routed Linear sessions receive an **Open Overlord** link to `/app/dashboard?work=<id>` on the public domain configured for the Linear integration. The link opens the correct Work with the usual console authentication; no token is included in the URL. Any other links on the session are preserved. Temporary errors in linking are retried by the durable inbox without duplicating inputs or starting new turns. Already existing sessions also receive the link at their next message.
Requests with no rule receive an explicit error, without staying in Starting agent.
A follow-up keeps the initial snapshot. Changing a rule or agent applies to new jobs.

## Console

- **Board**: Works by state, manual start (request, Team, agent, environment), and for each Work the
  conversation, requirements, plan, Tasks, approvals, verification, trace and confirmed results.
  Direct link via `/app/dashboard?work=<id>`.
- **Integrations**: Codex login, Claude Code token, GitHub App, Linear apps and installations.
- **Agents**: the registry of agents, skills and tools, the only agent catalog
  ([ADR 0030](../adr/0030-catalogo-agenti-unico.md)). An agent does not own repositories.
- **Teams**: the Profiles.
- **Settings**: Environments, Triggers (Intake rules and automations), Repositories (GitHub App catalog and work
  files), Usage and limits, Notes, Security, Limits and backends, History.

## Routing

An Intake rule names an integration, an optional match (project, team, attributes such as `trigger`), a priority
and a Profile. Project takes precedence over team, then attributes; on a tie the higher priority wins, and a
complete tie blocks the start. A request that matches no rule, or whose repositories require different
environments, stays listed under Settings → Triggers and is reprocessed only on demand.
See [Triggers](../manual/teams-and-intake.md) and the [sources](../manual/api.md#which-team-runs-a-request).

Routing chooses no repository. The agent searches the GitHub catalog and requests an explicit checkout;
ambiguous names require clarification.

## Persistence and resumption

SQLite stores inbox, Work, FIFO inputs, sessions, executions, leases, Tasks, requirements,
approvals, outbox, settings and the agent registry. Immutable agent versions preserve earlier Works.
The runtime's session is resumed when valid; otherwise the context is rebuilt from inputs and results
([ADR 0031](../adr/0031-sessione-runtime-sul-workspace.md)).
An expired lease after an uncertain invocation requires review; the model is not blindly called again.
A definitive failure or timeout queues an error notification to the source when replies are enabled.
Intermediate attempts do not notify repeatedly; event and receipt are recorded durably.
On a Linear Agent Session an `error` activity is published, with the cause and an instruction to resume.
An explicit user interruption is not presented as an operational error.

Files stay in `v2-workspaces/<hash>`, archives in `v2-archives/<hash>`.
WorkspaceDefinition contains only ID, version, isolation and storage provider.
A Work owns zero, one or more checkouts under `repos/<name>-<id>`, each with a dedicated branch.
Agent and workspace have no one-to-one constraint with repositories.
Archive/restore also preserves uncommitted changes; checks reject symlinks and inconsistent identities.

Environment lifecycle:

- `per_execution`: new compute per turn, files preserved.
- `per_work` (default): reuse within an idle timeout and a maximum duration.
- `persistent`: explicit reservation per Work and owner, maximum 30 days.

A Work left `waiting` for a week is completed by default ([ADR 0032](../adr/0032-chiusura-dei-work-in-attesa.md)),
and the workspace of a closed Work is archived, then deleted ([ADR 0025](../adr/0025-rilascio-del-workspace.md)).

## Compose

Supported start: [Docker Compose](../manual/install-compose.md).
The seed is copied only on first start. Active configuration: /overlord/data/orchestration.json.
General agent, empty folder and Codex environment make up the initial configuration.
Agents, Teams and Intake rules are created from the console; no data is imported.
Settings live in the database after the first start ([ADR 0023](../adr/0023-impostazioni-nel-database.md)).
execution.db holds core state; state.db holds Linear OAuth and inbox.

## Admin APIs

All require the admin token or a console sign-in ([ADR 0024](../adr/0024-accesso-oidc.md)). The main ones are
below; the [API reference](../manual/api.md) covers sources, registry and settings.

| Endpoint                                                | Use                                 |
| ------------------------------------------------------- | ----------------------------------- |
| GET /engine/status                                      | Engine, execution status and counts |
| GET, POST /work                                         | List and manual start               |
| GET /work/:id                                           | Inputs, session, executions, outbox |
| POST /work/:id/turns                                    | Next input                          |
| GET /board, GET /work/:id/plan                          | Board, requirements and Tasks       |
| GET, POST /work/:id/decisions                           | Approvals                           |
| POST /orchestration/works/:id/{retry,close,cancel}      | New attempt, close, cancel          |
| GET /orchestration/configuration                        | Catalogs and revision               |
| GET /profiles, PUT /profiles/:id                        | Teams                               |
| GET /intake-rules, PUT /intake-rules/:id                | Intake rules                        |
| PUT, DELETE /definitions/workspaces/:id                 | Storage definitions                 |
| PUT, DELETE /definitions/environments/:id               | Environment definitions             |
| GET /repositories, GET /work/:id/repositories           | GitHub App catalog, checkouts       |
| GET /routing/unassigned, POST /routing/events/:id/retry | Unrouted requests, reprocessing     |

A manual start requires `prompt`, `agentId`, `environmentId`.
`workspaceId` is optional: if omitted, the first storage compatible with the backend is selected.
`profileId` (the Team) is optional: without it the Work gets the default autonomy.
`repositoryHints`: optional references to guide the search; they do not clone automatically.
No delivery selector: the goal derives from the request. PRs are created explicitly through tools, never from a push alone.
`idempotencyKey` deduplicates creation; reuse with different parameters returns a conflict.
Definition and settings editors require `expectedRevision`; concurrent changes return 409.
Switching a local backend on or off requires a restart; remote SSH machines do not.

Linear OAuth and installation credentials remain managed by the existing app.
The OAuth outbox uses a ledger: an uncertain write is not automatically duplicated.

## GitHub App and repository tools

The runtime receives an MCP endpoint `/execution-tools` with a temporary token limited to the active execution.
Tools: `list_repositories`, `list_checkouts`, `checkout_repository`; publication is native `git push`, verified by `create_pull_request`.
The agent also receives `create_pull_request`. For Linear Work, the official `linear` MCP server
is linked automatically through the `/execution-mcp/linear` proxy, with a temporary token
revoked at the end of the execution. Overlord authenticates requests to `https://mcp.linear.app/mcp`
with the App's OAuth token for the source organization, renewing it when necessary.
No additional personal login; App credentials stay on the server.
The agent can search, create and update issues, projects and comments using the official catalog,
within the App's permissions and organization. It is not limited to the starting issue alone.
`linear.read` enables the link; writes require `linear.write` and the `linear.mcp` action.
Without write permissions, the proxy uses the official `/mcp/readonly` endpoint.
PR creation returns the confirmed GitHub URL and links the PR to the current Linear issue.
PRs and automatic deliveries use Overlord's durable controls, publishers and receipts.
Linear MCP operations go directly to the provider during the turn, even with a single runtime slot.
The proxy does not repeat writes on error; the agent checks the provider state before retrying and returns the confirmed URL.
Intake rules and Teams define what starts and how it runs; instructions guide execution and results.
`get_work_progress`, `edit_plan`, `propose_requirements`, `update_requirement`, `run_verification` and
`record_verification` keep the plan, requirements and verification in the Work; `ask_owner` asks the owner a
question and `remember_note` saves a hint for later Works.
Recorded checks report command, outcome (`passed`, `failed`, `not_run`) and descriptive evidence.
The Work page shows recorded data, without inferring passed tests from the mere completion of the turn.
Checks prior to these tools remain readable in the conversation, without generating fictitious verifications.
Global permissions `allowedActions` and `allowedCredentials` remain binding.
Git runs inside compute. `github.cli`, `github.write` and `repository.write` enable native
authentication of `gh` and Git HTTPS with temporary GitHub App tokens, limited to repositories linked to the Work.
The helper requests credentials from `/execution-github-credentials` during an active execution; no installation
token is saved to disk. Inside a checkout, normal `git push` and `gh pr create` are used;
outside a checkout set `GH_REPO=owner/repository`. Multiple repositories in the same Work are supported.
Authorization concerns the repository selected among those accessible to the App, even if checkout
preparation is not yet complete: a failed clone does not prevent recovery with native Git.
The `ref` parameter of `checkout_repository` indicates an already existing upstream base branch; omitting it uses the default.
New branches are created after checkout with Git. A preparation that failed before recording the base can be
retried by correcting `ref`, without deleting local files; checkouts already ready keep their pinned base.
The App private key and admin token remain on the server.

Author and committer are `<app-slug>[bot]`, email `<bot-user-id>+<app-slug>[bot]@users.noreply.github.com`.
The bot ID is resolved by GitHub, distinct from the App ID. No generic or host identity fallback.
The runtime injects Git variables and the checkout configures a local identity. Push verifies author and committer
of every commit introduced after the initial base; a different identity blocks publication without rewriting history.
Managed push excludes from validation both the initial snapshot and the history of the updated upstream base,
so merges of new upstream commits are not mistaken for commits created by the agent.
Native Git uses the injected bot identity; the App token identifies the publishing actor, it does not rewrite the author of existing commits.
Bot attribution does not imply cryptographic signing of commits.

## Verification

`npm test`, `npm run lint`, `npm run typecheck`.
`test/single-engine.test.ts` tests manual/Linear in the same scheduler with simulated providers.
`OVERLORD_V4_COMPOSE_TEST=1` enables an isolated Compose fixture, with no AI or provider writes.
Docker and SSH suites require their respective flags described in the tests.
