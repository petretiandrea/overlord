# Single v2 engine

Reference: [overlord-design-v2.md](../../overlord-design-v2.md).
Manual and Linear starts go through the same core, database, scheduler and Codex adapter.

## Flow

1. The admin API or an authenticated Linear webhook records a durable entry.
2. The adapter converts the event into a TriggerEvent. The core selects a deterministic Binding.
3. The Binding pins agent, workspace, environment and policy in the Work.
4. ExecutionScheduler serializes inputs per Work; executions of different jobs respect a global limit.
5. WorkspaceManager prepares files, ExecutionBackend prepares compute, AgentRuntime runs Codex.
6. The agent uses tools for PRs and Linear updates; the same engine records durable receipts. The outbox delivers the final summary to the source according to policy.

A Work identifies a stable external resource: organization/integration + issue, or project comment thread.
New Agent Sessions of the same issue continue the same Work. A manual start creates a manual resource.
A new explicit Agent Session reopens a completed or cancelled Work, keeping files and snapshot.
A new message in the same conversation resumes a closed, interrupted or failed Work, keeping files and context. There is no need to create a new Linear session. Deliveries prior to closing and duplicate webhooks do not restart work. After an error, a request left pending and new instructions are processed together in one turn.

During execution, intermediate public messages appear in the Work conversation and as Linear updates; the final reply is sent only once. The UI shows the latest actual activity and tool status, without exposing internal reasoning or tool arguments.
Routed Linear sessions receive an **Open Overlord** link to `/app/dashboard?work=<id>` on the public domain configured for the Linear integration. The link opens the correct Work with the usual console authentication; no token is included in the URL. Any other links on the session are preserved. Temporary errors in linking are retried by the durable inbox without duplicating inputs or starting new turns. Already existing sessions also receive the link at their next message.
Requests with no rule receive an explicit error, without staying in Starting agent.
A follow-up keeps the initial snapshot. Changing a rule or agent applies to new jobs.

## Console

- **Jobs**: start from goal, agent and environment; single page with conversation, updatable plan, verification and confirmed results. Direct link via `?work=<id>`.
- **Agents**: single catalog of names, instructions and model. An agent does not own repositories.
- **Rules**: single editor for Linear starts. Select entry point, event, scope, agent, files, environment, result and lifecycle.
- **Repositories**: catalog accessible through the GitHub App, with no mandatory registration.
- **Workspaces**: file space per Work and storage definitions, distinct from repositories and temporary environments.
- **Rules → Environments**: definitions for new jobs, active compute, stop and reconciliation.
- **Connections**: Codex login, Claude Code credential, GitHub App, Linear apps and installations.

## Routing

A Binding belongs to a configured entry point. A match can limit project, team and trigger attribute:
`linear.issue` or `linear.project-comment`.
Project takes precedence over team, then a rule with no scope; on a tie the higher priority wins.
A complete tie blocks the start. Routing chooses storage, without imposing a repository.
The agent searches for repositories in the GitHub catalog and requests an explicit checkout; ambiguous names require clarification.
Requests with no rule appear in Linear Rules; after correction an administrator can reprocess them.
Reprocessing does not happen automatically.

## Persistence and resumption

SQLite stores inbox, Work, FIFO inputs, sessions, executions, leases, outbox and instruction snapshots.
Agent identity matches the Agents catalog; immutable versions in SQLite preserve earlier jobs.
The native Codex handle is reused when valid; otherwise the context is rebuilt from inputs and results.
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
- `per_work`: reuse within timeout and maximum duration.
- `persistent`: explicit reservation per Work and owner, maximum 30 days.

## Compose

Supported start: [Docker Compose](../compose.md).
The seed is copied only on first start. Active configuration: /overlord/data/orchestration.json.
General agent, empty folder and Codex environment make up the initial configuration.
Catalogs and rules are created from the console; no data is imported.
execution.db holds core state; state.db holds Linear OAuth and inbox.

## Admin APIs

All require a Bearer token.

| Endpoint                                  | Use                                          |
| ----------------------------------------- | -------------------------------------------- |
| GET /engine/status                        | Engine, execution status and counts          |
| GET, POST /work                           | List and manual start                        |
| GET /work/:id                             | Inputs, session, executions, outbox, resources |
| POST /work/:id/turns                      | Next input                                   |
| POST /orchestration/works/:id/retry       | New attempt                                  |
| POST /orchestration/works/:id/close       | Close                                        |
| POST /orchestration/works/:id/cancel      | Durable cancellation                         |
| GET /orchestration/configuration          | Catalogs and revision                        |
| PUT, DELETE /orchestration/bindings/:id   | The only operational rules                   |
| PUT, DELETE /definitions/workspaces/:id   | Storage definitions                          |
| GET /repositories                         | GitHub App catalog                           |
| GET /work/:id/repositories                | Checkouts of the Work                        |
| PUT, DELETE /definitions/environments/:id | Environment definitions                      |
| GET /routing/unassigned                   | Entries with no rule and no Work             |
| POST /routing/events/:id/retry            | Administrative reprocessing                  |

A manual start requires `prompt`, `agentId`, `environmentId`.
`workspaceId` is optional: if omitted, the first storage compatible with the backend is selected.
`repositoryHints`: optional references to guide the search; they do not clone automatically.
No delivery selector: the goal derives from the request. PRs are created explicitly through tools, never from a push alone.
`idempotencyKey` deduplicates creation; reuse with different parameters returns a conflict.
Definition/rule editors require `expectedRevision`; concurrent changes return 409.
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
Rules define entry point, agent and environment; instructions guide execution and results.
`get_work_progress`, `update_work_plan`, `record_verification` keep plan and verification in the Work.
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
