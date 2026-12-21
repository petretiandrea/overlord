# Handoff for the incoming agent

Updated: November 17, 2026. Repository: `E:\Projects\overlord`.
Operational document for continuing work on the project; it is not a user guide.

## Read before acting

1. Read this document and the `AGENTS.md` instructions provided in the session.
2. Check `git status --short`. The work is committed on `main` (no PRs: pushes go directly). Do not reset, clean or mass-restore.
3. Read the [original design](overlord-design-v2.md) and the [implemented state](docs/guida/design-v2.md).
4. Check the Compose state before changing services or starting new turns.
5. Follow the new user request. The features described here are already implemented; do not start over from the old design or repeat publication recoveries.

**Sources of the current state** (this file does not duplicate it): [roadmap and progress](docs/roadmap-tasks.md), [implemented state](docs/guida/design-v2.md), [API](docs/api.md), [decisions](docs/adr/README.md). The sections below are preferences, operational constraints and history: in case of conflict, those documents and the code win.

## User preferences and decisions

- Replies in Italian, very concise. Action and evidence before explanations.
- Proceed autonomously on authorized activities; avoid repeated requests for confirmation.
- The application must always be usable via Docker Compose.
- Single engine for manual jobs and Linear. Do not reintroduce routing, agent catalogs or deliveries in parallel.
- New project: no migrations or backward-compatibility layers with the old engine.
- Agent and workspace are not tied to a repository. Each Work can use zero, one or more repositories.
- The agent must be able to complete requested actions through tools, without replying "wait for Overlord/outbox".
- Git identity of new commits: the GitHub App, not a human user or a generic identity.
- Do not start real AI or provider writes for regular tests. Production recoveries are separate operations, to be justified and verified.
- Do not restart the controller during active executions. Do not use `docker compose down -v` on existing data.

Global workflow requested by the user: `development-orchestrator` for routing, handoff and Linear operations; specialized skills for already-defined phases. Global skills live under the user's Codex directory. Do not start subagents without an applicable instruction authorizing delegation.

## State and checks: tell the dates apart

**Last verified release: November 14, 2026.**

- Most recent feature: `Open Overlord` link in Linear Agent Sessions.
- Compose was recreated only after the BEAES-1 turn finished; the container was healthy.
- Health HTTP 200; public Work page HTTP 200.
- Link verified through the Linear API, with no duplicates.
- Suite: 119 tests in total, 114 passed, 5 integrations skipped. Build/typecheck and lint passed.
- Local evidence: `.tmp-linear-session-links-tests.log`, `.tmp-linear-session-links-lint.log`, `.tmp-linear-session-links-build.log`. These are session logs, not canonical documentation.

**Check of November 17, 2026:** Docker not reachable. Error:

```text
failed to connect to the docker API at npipe:////./pipe/dockerDesktopLinuxEngine; check if the path is correct and if the daemon is running: open //./pipe/dockerDesktopLinuxEngine: The system cannot find the file specified.
```

The live state of services, Works, PRs and CI was not updated on this date. Do not declare the service currently healthy based only on the previous release. Docker Desktop was not started to prepare this document.

## Current architecture

```text
UI / manual API / Linear webhook
  → TriggerEvent normalization and durable inbox
  → Binding routing and stable Work
  → scheduler, lease, inputs serialized per Work
  → durable workspace + Docker/SSH compute
  → Codex runtime + GitHub/Linear tools
  → results and deliveries to the source
```

- A Linear Work is identified by organization/integration + external resource. New Agent Sessions of the same issue continue the same Work.
- Route and agent version are fixed on the Work. Changes to rules or agent apply to new works.
- The workspace keeps files; the environment is temporary/reusable compute. Modes `per_execution`, `per_work`, `persistent`.
- A Codex handle is reused only when valid and compatible with the environment; otherwise the context is rebuilt from inputs and results.
- A lease lost after an invocation with an uncertain outcome does not authorize a blind rerun of the model.
- Single agent catalog; the "Default delivery" selector was removed. Goal and actions depend on the request.

### Persistence and configuration

| Path in the controller | Content |
| --- | --- |
| `/overlord/data/execution.db` | Works, inputs, executions, leases, outbox, agent catalog, environments and workspaces |
| `/overlord/data/state.db` | OAuth, Linear inbox, session/issue associations and delivery ledger |
| `/overlord/data/orchestration.json` | Active configuration |
| `/overlord/data/v2-workspaces/<hash>/files` | Durable files of the Work |
| `/overlord/data/v2-archives/<hash>` | Workspace archives |

`deploy/orchestration.json` is a seed copied only on first start. Changing it does not update configuration that is already persisted. Permissions and runtime/backend require a restart; rules/catalogs can be edited from the console subject to their respective constraints.

## Fixes already implemented: do not redo them

### Resumption and progress

- A new message in the same conversation resumes a Work that is `completed`, `canceled`, `failed` or `needs_attention`.
- Fixed a message that called a Work in `needs_attention` "closed" and prevented resumption even from a new session.
- Deliveries prior to closure and duplicate webhooks do not reopen work.
- An explicit retry merges the failed input and new instructions up to the last watermark, avoiding two successive executions of the same attempt.
- A final failure/timeout enqueues a Linear `error` notification, when reply is enabled. Intermediate retries do not send repeated errors.
- The runtime keeps the structured cause of `turn.failed`/`error`, with redaction of known secrets.
- Intermediate public messages and tool state persist on the Work. Linear receives `thought` updates and the final `response`.
- Internal reasoning and raw tool arguments/output are not forwarded as progress.

### Official Linear MCP

- The runtime exposes the `linear` MCP server through the `/execution-linear` proxy.
- The proxy uses the App's OAuth for the Work's organization; the App token stays in the controller. A temporary grant identifies the active execution.
- The official catalog allows searching, creating and editing issues/projects/comments; the old set limited to the current issue only was removed.
- `linear.read` enables the connection. Writes require `linear.write` and the `linear.mcp` action; otherwise the official endpoint is read-only.
- The proxy handles JSON/streaming and session isolation. It does not automatically repeat writes with an uncertain outcome.

### GitHub App, Git and gh

- Observed bot: `overlordagent[bot]`.
- Observed email: `345999177+overlordagent[bot]@users.noreply.github.com`.
- The bot identity lookup is authenticated through the App installation: the previous anonymous lookup could return 403 and prevent Codex from starting.
- The runtime injects the bot as author and committer for new commits.
- Native `gh` and Git HTTPS use temporary App tokens scoped to a single repository, obtained from `/execution-github-credentials`.
- The broker requires an active execution and a repository selected/authorized in the Work. **It does not require a `ready` checkout**: the `preparing` state must not prevent recovery from a failed clone.
- Permissions: `github.cli` action, `github.write` and `repository.write` credentials.
- From a checkout: normal `git push` and `gh pr create`. Outside a checkout: `GH_REPO=owner/repository`.
- The App private key and the admin token stay in the controller. The installation token is not saved to disk by the helpers.
- Managed push validates local commits, excluding the initial snapshot and the history of the updated upstream base.
- A diverged remote branch returns an explicit `non-fast-forward` error; do not resolve it with an unauthorized force-push. Publish to a new branch with native Git.
- `checkout_repository.ref` is an **existing upstream base branch**, not a new branch to create. Omitting it uses the default.
- A failed preparation with no recorded base is retryable with the correct `ref`. Existing files are kept; a ready checkout keeps its fixed base.

Native `gh` writes and Linear MCP writes go straight to the provider: do not assume they all pass through the outbox or automatically update the managed checkout's metadata. Confirm the real SHA/URLs before declaring publication.

### Open Overlord link

- `LinearClient.addSessionExternalUrl` keeps other links with `addedExternalUrls`; it reads provider state to avoid duplicates.
- `LinearAdapter.linkExecutionSession` derives the public origin from the configured callback, verifies the organization and generates `/app/dashboard?work=<id>`.
- Intake adds the link after routing. A link failure is retried by the inbox; event deduplication prevents new inputs/turns.
- New sessions and later follow-ups receive the link. Stop and unrouted requests do not add it.
- No token in the URL. Access follows the usual console authentication.
- Do not confuse this external integration with native Coding Sessions hosted by Linear. Replacing the Linear sandbox with Overlord has not been implemented.

## Files to know

| Area | Files |
| --- | --- |
| Composition root | `src/main.ts` |
| Intake and conversation | `src/unified-work.ts`, `src/unified-linear.ts` |
| Scheduler and resumption | `packages/core/src/application/scheduler.ts`, `ingest.ts` |
| Work repositories | `packages/core/src/application/repositories.ts` |
| Persistence | `packages/core/src/adapters/sqlite-*.ts`, `directory-workspaces.ts` |
| Managed Git | `packages/core/src/adapters/git-checkouts.ts` |
| Runtime and CLI authentication | `packages/codex/src/runtime.ts`, `github-access.ts` |
| Grants and tools | `src/repository-tools.ts`, `src/work-tools.ts`, `src/linear-mcp.ts` |
| GitHub App | `packages/github/src/auth.ts` |
| Linear | `packages/linear/src/client.ts`, `adapter.ts`, `managed.ts`, `execution-publisher.ts` |
| Work UI | `ui/src/pages/Activity.tsx`, `WorkDetail.tsx` |

Relevant tests: `single-engine.test.ts`, `execution-runtime-v3.test.ts`, `execution-scheduler-v3.test.ts`, `execution-outbox-v3.test.ts`, `repository-tools.test.ts`, `git-checkouts.test.ts`, `github-access.test.ts`, `linear-work-tools.test.ts`, `linear-http.test.ts` under `test/`.

## Real cases and recoveries performed

The following states are historical; verify the provider before new actions.

| Issue | Work ID | Observed outcome |
| --- | --- | --- |
| BEAES-1 | `efdb080a-2433-473d-8883-c13ba7e82ed0` | Open Overlord link verified on 11/14. Active turn left to finish before release. |
| BEAES-6 | `9fdc5e39-d74b-4cd3-ade5-17e21b2e2f13` | Commits `61efd4f` and `1c31a2e` recovered onto a new branch; result recorded in Work and Linear. |
| BEAES-14 | `d5acd170-e5e1-4634-87ac-434fd399dc6e` | An issue-creation request had revealed the limit of the old Linear tools; fixed with the official MCP. |
| BEAES-16 | `3eb8a469-50f2-4466-b19e-7e116124b685` | Commit `8ecb161` recovered; draft PR #168 opened and linked to Linear. |

- BEAES-6: [published branch](https://github.com/beaesthetic/beaesthetic-backend/tree/overlord/beaes-6-dependabot-go-tidy-1c31a2e), verified SHA `1c31a2e4e681253281ceeaa5b808c1681752afe1`. In that recovery the user had asked for a branch only: **no PR opened**. PR #116 is a historical reference, not a new PR from the recovery.
- BEAES-16: [PR #168](https://github.com/beaesthetic/beaesthetic-backend/pull/168), verified SHA `8ecb161cfdcc94cd02b0073ad90a07a3011e02a1`. It changes 16 Dependabot prefixes from `chore(scope)` to `fix(scope)` for Release Please. Current PR/CI state not verified on 11/17.
- BEAES-16 had a manual clone in `/workspace/beaesthetic-backend` after the managed checkout failed. Do not assume all changes are exclusively under `repos/`.
- The administrative recoveries updated the plan and deliveries with real evidence; no fictitious test reports were created and no agents were restarted to simulate success.

## Operational restart

Host environment: Windows, PowerShell, Node >=22. The current image runtime uses Node 24 and Codex CLI `0.164.0` in the Dockerfile. For details follow [Compose](docs/compose.md).

```powershell
git status --short
docker version
docker compose ps
docker compose logs --tail 100 overlord
```

When Docker is available, verify through the authenticated API at least:

- `GET /health`: service health.
- `GET /engine/status`: engine state.
- `GET /orchestration/executions`: no `queued`, `provisioning` or `running` execution before a restart.
- `GET /work/<id>`: inputs, executions, last error, progress and outbox.

Local console: `http://127.0.0.1:3000/`. Observed public host: `https://overlord.sbriccohouse.org`.
Credentials are in existing configuration/volumes: do not print them, do not copy them into the document and do not put them in links.

Regular local checks:

```powershell
npm test
npm run lint
npm run typecheck
```

Regular tests use fake providers. Docker/SSH integrations require explicit flags; do not enable them indiscriminately.
On this machine the sandbox may block Node spawn or Docker access: use the escalation provided by the tools, without circumventing it.

Authorized release, **only once an idle state is verified**:

```powershell
docker compose build overlord
docker compose up -d --wait --wait-timeout 900 overlord
```

During a previous session, a build redirected to a log sometimes reported exit 1 in the tool while still ending with `Image overlord-overlord Built`. In that case check the log and the artifact, then health: do not ignore genuine errors.

## Checklist for the next agent

1. Do not use historical summaries as a current diagnosis: read the latest error and the provider state.
2. If a push is blocked: check the actual checkout, changes, commit identity, base, remote divergence, grants and permissions. Do not confuse a 403 from the Overlord broker with a GitHub rejection.
3. Before retrying writes, check whether the branch/PR/issue already exists. Never create duplicates or rewrite history to get around an error.
4. Respect the last instruction in the issue's specification: "publish branch, I'll open the PR" takes precedence over an earlier PR request.
5. Preserve the working tree and volumes. Do not restore deleted legacy files to make an old suite green.
6. Change only what the next task requires. At the end, report what was changed, the real checks and what remains unverified.
