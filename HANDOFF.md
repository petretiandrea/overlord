# Handoff for the incoming agent

Operational constraints and lessons for continuing work. It is not a user guide and holds no dated state: for the
current state read the code, the [roadmap](docs/roadmap-tasks.md) and the provider. Where it disagrees with
[AGENTS.md](AGENTS.md) or the code, they win.

## Before acting

1. Read [AGENTS.md](AGENTS.md) (rules, layout, commands, workflow and deployment) and
   [GLOSSARY.md](GLOSSARY.md).
2. Check `git status --short`. Do not reset, clean or mass-restore.
3. Read the [implemented design](docs/guida/design-v2.md) for the area you touch, then its
   [ADRs](docs/adr/README.md).

## User preferences

- Replies in Italian, very concise. Action and evidence before explanations.
- Proceed autonomously on authorized activities; avoid repeated requests for confirmation.
- The application must always be usable via Docker Compose.
- Use `development-orchestrator` for routing, handoff and Linear operations, and specialized skills for
  already-defined phases. Do not start subagents without an instruction that authorizes delegation.

## Constraints

- One engine for manual Works, Linear and every other source. Do not add routing or deliveries in parallel:
  Profiles ("Teams" in the console) and Intake rules decide what starts
  ([ADR 0017](docs/adr/0017-profilo-e-regola-di-ingresso.md)).
- Agent and workspace are not tied to a repository. A Work uses zero, one or more repositories.
- The agent completes requested actions through tools; it never answers "wait for Overlord/outbox".
- New commits are authored and committed by the GitHub App bot, never by a person or a generic identity.
- Do not start real AI calls or provider writes for tests. A recovery on production is a separate operation,
  to be justified and verified.
- Do not restart the controller during active executions. Do not use `docker compose down -v` on existing data.

## Lessons

### Work and conversation

- A new message in the same conversation resumes a Work that is `completed`, `canceled`, `failed` or
  `needs_attention`. Deliveries older than the closure and duplicate webhooks do not.
- A retry merges the failed input and the newer ones into one execution.
- A lease lost after an invocation with an uncertain outcome does not authorize a blind rerun of the model.
- Internal reasoning and raw tool arguments or output are never forwarded as progress.

### Git, GitHub and Linear

- `gh` and Git over HTTPS use short-lived App tokens for one repository, from
  `/execution-github-credentials`. The broker needs an active execution and a repository selected in the Work,
  **not** a `ready` checkout: a failed clone must stay recoverable.
- The App private key and the admin token stay in the controller.
- A diverged remote branch fails with `non-fast-forward`. Do not force-push: publish a new branch.
- `checkout_repository.ref` is an **existing upstream base branch**, not the branch to create.
- Native `gh` writes and Linear MCP writes go straight to the provider: they skip the outbox and do not update
  the managed checkout's metadata. Confirm the real SHA and URLs before declaring publication, and check what
  already exists before retrying a write.
- A 403 from the Overlord credential broker is not a GitHub rejection.
- "Publish the branch, I'll open the PR" in the latest instruction overrides an earlier request for a PR.

### Persistence and configuration

- `deploy/orchestration.json` only seeds the first start. After that settings, agents, Teams and Intake rules
  live in the database and are edited from the console or the API
  ([ADR 0023](docs/adr/0023-impostazioni-nel-database.md)).
- Switching the local Docker or Kubernetes backend on or off needs a restart.
- The workspace holds the files of a Work; the environment is disposable compute.

## Files to know

| Area                    | Files                                                                                             |
| ----------------------- | ------------------------------------------------------------------------------------------------- |
| Composition root        | `src/main.ts`, `src/wiring/`                                                                      |
| Intake and conversation | `src/work/service.ts`, `packages/linear/src/intake.ts`, `packages/core/src/application/ingest.ts` |
| Scheduler and Tasks     | `packages/core/src/application/scheduler*.ts`, `src/work/task-execution.ts`                       |
| Persistence             | `packages/core/src/adapters/sqlite-*.ts`, `directory-workspaces.ts`                               |
| Managed Git             | `packages/core/src/adapters/git-checkouts.ts`                                                     |
| Runtimes                | `src/runtimes.ts`, `packages/codex`, `packages/claude`                                            |
| Grants and tools        | `src/repository-tools.ts`, `src/work/tools.ts`, `src/provider-mcp.ts`                             |
| Providers               | `packages/provider`, `packages/github`, `packages/linear`, `packages/slack`                       |
| Console                 | `ui/src/App.tsx`, `ui/src/pages/`                                                                 |

## Finishing

Report what was changed, which checks really ran and what remains unverified. Do not restore deleted legacy
files to make an old suite green.
