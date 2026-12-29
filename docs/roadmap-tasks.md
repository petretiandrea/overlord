# Overlord roadmap → Devin level

Updated: 2026-11-17. Source of truth for priorities and progress.
Legend: `[ ]` to do · `[~]` in progress · `[x]` done · `[!]` blocked.
Rule: update this file on every task touched (status + short note with evidence).

Goal: an agent that receives tasks from Linear/UI/GitHub, works in a prepared sandbox, verifies on its own, opens PRs, reacts to review/CI, with live visibility and costs under control.

---

## P0 — Reliability and trust (blocks serious use)

### T01 Secure the uncommitted rewrite

- [x] Check `git status`, no secrets/logs (`.tmp-*.log`, `.playwright-mcp/`) to commit
- [x] Update `.gitignore`
- [x] Commit in logical phases (core, adapters, runtime, linear/github, ui, docs, test)
- [x] Pushed directly to `main` (user's choice, no PR); temporary branch deleted
- [ ] Protect `main` (optional, requires repo settings)
- Acceptance: clean working tree, `npm test`, `lint`, `typecheck`, `build` green on CI

### T02 End-to-end smoke test in CI

- [x] Fake runtime and backend (`test/fixtures/engine.ts`, shared fixture)
- [x] HTTP scenario: request → Work → execution → `waiting` (`test/smoke-e2e.test.ts`); delivery to provider not covered
- [x] Scenario: failed follow-up → `failed`/`needs_attention` → new input resumes the same Work
- [~] `/health` exposes counters (queued/provisioning/running/unroutable), 503 if a check throws. Missing: lease and backend reachability
- Acceptance: CI job that fails if the base flow breaks

### T03 Safe release (drain + rollback)

- [x] Drain: `POST /engine/drain|resume`, `/engine/status` with `draining`/`active` (scheduler does not claim new executions; test in smoke-e2e)
- [~] `deploy/release.mjs` (build → drain → swap → health → rollback). Verified only with `--dry-run`: no real release performed
- [x] Image `overlord:${OVERLORD_IMAGE_TAG}` (tag = SHA), `overlord:previous` for rollback, `stop_grace_period: 2m`
- Acceptance: deploy without manual intervention and without interrupting active turns

### T04 Regressions from manual recoveries

- [x] `test/recovery.test.ts`: BEAES-16 (wrong base → retry; different local base → refusal with files preserved) and BEAES-6 (divergent push rejected, commits intact, publication on a new branch). Already covered before: credential broker with `preparing` checkout
- [~] `diagnoseRecovery` (pure, core/domain) → `recovery` field in `GET /work/:id` → "Manage job" section in the console with buttons to retry the Work and failed delivery. Incomplete checkout: diagnosis only. UI not tried in a browser
- Acceptance: historical cases covered by tests; no repeatable manual administrative recovery

### T05 Reconciler for uncertain outcomes

- [~] `WorkReconciler` (core/application) + read-only `verify()` on publishers: GitHub PR (the Work's own, open or with action marker) and Linear comment. Delivered → `succeeded` with receipt; absent → requeued; not verifiable → unchanged. Endpoint `POST /work/:id/reconcile`, "Check actual state" entry in the console. Open: verification of remote branch/SHA of checkouts (`publishedHead`)
- [x] Exit from `needs_attention` with evidence: the Work returns to `waiting` only if the last execution `succeeded` and there is no unresolved delivery
- [ ] Track direct writes (`gh`, Linear MCP) in the Work
- Acceptance: no Work stuck without a proposed action (not covered for failed executions: "Retry" is still needed)

---

## P1 — Core capabilities

### T06 Second AgentRuntime: Claude Code

- [x] `packages/claude` (`ClaudeCodeRuntime`): `claude -p --output-format stream-json`, native `--resume` sessions, MCP (repo/Linear) via private file, `gh`/Git with App token, secret redaction, cancellation
- [x] Trusted context shared with Codex (`trustedAgentContext` in core) and `gh` helper moved to core
- [x] Per-agent selection (`agentSelection.provider: codex|claude`) in API, catalog and console; `claude.login` credential; default image with `@anthropic-ai/claude-code`
- [x] Tests with a fake CLI (`test/claude-runtime.test.ts`); CLI flags checked with `claude --help`
- [ ] Never run against real Claude: needs `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY` in the controller and an image rebuild (the existing `overlord-default:codex-node24` does not have the CLI). Already persisted configs must be updated with `claude.login` in `allowedCredentials`
- Acceptance: same Work runnable with two runtimes (to be tried live)

### T07 Autonomous verification (test/lint/build)

- [x] Verification commands in the environment blueprint (`environments[].blueprint.verify`, doc in `docs/guida/controlli.md`; replaces per-repository recipes)
- [x] `run_verification` tool: Overlord runs the commands and records outcome + SHA on the Work (`source: "overlord"`), not self-declared
- [x] `requireVerification`: managed PR and managed push denied without a passed verification on the latest commit, clean tree
- [ ] Automatic retry loop driven by Overlord: today the agent iterates on its own by calling the tool
- [ ] Native `git push`/`gh pr create` do not go through the gate (only the token block of `requirePlanApproval` stops them)
- Acceptance: managed PR only with passed verification (`test/recipes.test.ts`); never tried live

### T08 Planning with approval

- [x] `execution.requirePlanApproval` + `request_plan_approval` tool + `POST /work/:id/approval` + console panel
- [x] Until approval, managed push/PR and GitHub tokens for native Git/gh are denied; rejection with note → new turn
- [ ] Approval from Linear (today console/API only) and a dedicated `awaiting_approval` state (uses `approval.status`)
- [ ] Does not prevent local changes in the isolated workspace (it governs publication)
- Acceptance: publication blocked before approval (`test/plan-approval.test.ts`)

### T09 Prepared environments per repository

- [x] Per-repo `setup` recipe, run once per checkout/command revision after `checkout_repository`
- [ ] Derived images/snapshots after setup and `per_work` default for large projects
- [ ] Measurement of startup time before/after
- Acceptance: not reached (snapshot and measurement missing)

### T10 Browser in the environment

- [x] `browser` capability (docker backend), `packages/codex/browser` image with `@playwright/mcp` + Chromium, `playwright` MCP in Codex and Claude, explicit error if the image does not have it
- [ ] Image never built or tried live (not in the seed: weight and startup)
- [ ] Screenshots saved in `/workspace/.overlord/screenshots` but not attached to Work/PR
- Acceptance: not reached (only wiring verified with tests)

---

## P2 — Experience and observability

### T11 Live visibility

- [x] SSE stream `GET /work/:id/events` (full detail on every change) used by the console with polling fallback
- [x] Read-only changes: `GET /work/:id/diff` + panel, only while the agent is working
- [ ] Terminal: runtimes emit only tool labels, not command output (shown as activity)
- [ ] Mid-turn intervention: a message is queued and read at the next turn, it does not interrupt the turn
- Acceptance: stream and diff tested server-side (`test/live.test.ts`); UI not tried in a browser

### T12 Following PRs

- [x] Created PRs are recorded on the Work (`pullRequests`)
- [x] Signed (HMAC) `/github/webhook`: reviews, inline/issue comments, failed checks reopen the Work
- [x] `execution.maxFollowUps` limit (default 3) per PR; bot messages ignored; idempotency per delivery
- [ ] Not tried with real GitHub; the App manifest does not yet enable the webhook (manual configuration, see `docs/api.md`)
- [ ] PRs opened outside `create_pull_request` (e.g. native `gh pr create`) are not followed

### T13 Costs and limits

- [x] Tokens, cost (Claude only) and duration per execution (`usage`), from Claude Code and Codex
- [x] `execution.budget` (tokens, USD, executions, minutes) per Work: blocks the new execution
- [x] "Costs" dashboard in the console and `GET /usage`
- [ ] The limit is evaluated only at the start of an execution, not mid-turn; Codex does not report cost in USD
- [ ] Per-agent budget and alerts not done; Codex/Claude usage format not verified on real output

### T14 Knowledge and playbooks

- [x] Per-repository or global notes (`/knowledge`), injected into the trusted context
- [x] Playbooks per task type (`execution.playbooks`, regex on the first request; now registry skills, see T26)
- [x] Cross-Work memory: `remember_note` tool, shown as unverified hints, limits and rejection of obvious secrets
- [ ] No console page for notes (API only); no semantic search or expiry

### T15 New entry channels

- [x] GitHub issue: `/overlord` comment or `overlord` label, only listed users/repositories
- [x] Slack: Events API `app_mention`, verified signature, acknowledgement reply
- [x] Public API documented in `docs/api.md`
- [ ] The final result is not published to Slack; on GitHub the agent reports it with `gh`
- [ ] Not tried on real Slack/GitHub; no slash commands nor Teams/email

---

## P3 — Technical hygiene

### T16 Split large files

- [x] `scheduler.ts` 1007 → ~800 lines: outbox delivery extracted to `outbox.ts`
- [x] `environments.ts`: ports/types extracted to `environment-ports.ts`; `main.ts`: image preparation in `images.ts`
- [x] `ExecutionScheduler.execute` and the reconciliation logic of `EnvironmentService` are split into the steps they are made of
- Verification: same suite (no behavior change)

### T17 Isolation and security

- [x] Real state verified and documented in `docs/guida/sicurezza.md` (the Docker backend already has read-only rootfs, cap-drop, pids/cpu/memory, `none` network)
- [ ] Egress with allowlist, disk/I/O limits, mode for untrusted repositories: not done
- [ ] Windows ACL hardening: not done

### T18 Documentation

- [x] `HANDOFF.md` points to roadmap/design/API/ADR as sources of state; references to the working tree removed
- [x] Renamed to `overlord-design-v2.md` (links updated)
- [x] Short ADRs in `docs/adr/` (single engine, outbox, runtime, secrets, publication controls)
- [x] `HANDOFF.md` keeps only preferences, constraints and lessons; the dated state and the recovery history were removed

### T19 Tests on real providers

- [x] Publisher contract suite (GitHub PR, Linear comment) with a fake remote: idempotent retry, `verify` never "absent" if the remote is unreadable
- [x] Real Docker tests (6, backend and Codex-fixture) run locally and added as the CI `docker` job; they remain skipped by default outside CI
- [ ] No Linear/GitHub test workspace: no tests against real providers; SSH and Compose tests remain skipped (they require infrastructure)

---

## P4 — AI software factory (design v3)

Source: [design v3](guida/design-v3.md) and ADRs 0015 to 0021 (all proposed). Order follows the dependencies:
each task needs the ones before it. T12 (Following PRs) and T08 (Planning with approval) are superseded by T25
and T21; T13 (Costs and limits) is extended by T22.

### T20 Task model and plan operations (ADR 0015)

- [x] Tables for Tasks and requirements; plan revision with compare-and-set; the `edit_plan` operations tool (`SqliteTaskRepository`, `test/tasks-sqlite.test.ts`, `test/edit-plan-tool.test.ts`)
- [x] The old plan-approval flow is gone: no `request_plan_approval` tool, no `Work.approval`, no `POST /work/:id/approval`. Publishing follows the `publish` step like the others: decided once per Work with `POST /work/:id/decisions {step: "publish"}`, from the console ("Approve publishing") or from Linear (`/approve publish`)
- [x] `update_work_plan` and `Work.plan` are gone: `edit_plan` is the only plan tool, `get_work_progress` returns the Tasks, requirements and verifications, and the Work page shows the Tasks panel (the old "Plan" side panel is removed)
- [x] `Execution.taskId`; a Work with no plan runs as before, with no Task id
- [x] Pure domain model (`packages/core/src/domain/tasks.ts`): Task, plan operations with compare-and-set, cycle check, ready rule, transitions; `test/tasks.test.ts`
- [x] Persistence: `SqliteTaskRepository` (`orchestration_plans`, `orchestration_tasks`), immediate transactions, compare-and-set on the revision across connections; `test/tasks-sqlite.test.ts`
- [x] `edit_plan` agent tool (strict `parsePlanOperations`, stale revision returned as data with the current plan) and `get_work_progress` returns `tasks`; wired in `src/main.ts`; `test/edit-plan-tool.test.ts`. `update_work_plan` stays for now (the approval flow and the console still read `work.plan`)
- [x] `Execution.taskId` (optional) and the pure scheduling decision `selectTasksToStart` (global cap, per-Work parallelism, one Codex Task, budget); tests in `test/tasks.test.ts`
- [x] Storage allows one pending execution per Work and Task (`orchestration_one_pending_per_task`); executions without a Task stay serial
- [x] Per-Task sessions in storage (`getTaskSession`/`saveTaskSession`, table `orchestration_task_sessions`); no Task id means the Work's own session, so the single-Task path is unchanged
- [x] Storage keys for workspace instance, environment lease and active allocation by Work and Task (`taskId` optional on `EnvironmentLease`, `WorkspaceInstance`, `Allocation`); no Task id keeps the Work's own implicit Task
- [x] `EnvironmentService` takes the Task (`allocate(..., taskId?)`, task-scoped lease, environment record and allocation; release, abort, terminate, reconcile and finalize use the Task's lease). ADR 0022: the workspace stays one per Work and is prepared under the Work's lease, so Task environments share it; `WorkspaceManager` and the repository have no Task parameter again
- [x] `ExecutionScheduler.execute` passes the execution's Task to `allocate` and `workspace` (`test/execution-scheduler-v3.test.ts`: a Task execution gets its own workspace and allocation)
- [x] `ExecutionScheduler.startTasks`: with a plan store (`TaskPlanStore`, optional last constructor argument) each tick creates one queued execution per ready Task allowed by `selectTasksToStart` (`ExecutionConfig.maxParallelTasks`, default 1; the global cap), moves the Task to `running`, and skips Tasks that already have an active execution; Task executions no longer block the Work's own input execution
- [x] Task execution semantics in the scheduler (`TaskExecution`: plan store plus the Task prompt builder): a Task execution gets the Task's prompt as context, settles its Task as `done` on success and `failed` on a final failure, keeps its Task on an infrastructure retry; a failed Task keeps the Work `waiting` while other Tasks can run and puts it in `needs_attention` when nothing is left to start or run
- [x] Integration step in the scheduler (ADR 0018): `TaskExecution.integrate` merges a finished Task into the Work's branch, one Task at a time per Work; `merged` makes the Task `done`, a conflict makes it `conflict` (message recorded on the execution), an error makes it `failed`; nothing is resolved by itself
- [x] Git implementation of `TaskExecution.integrate`: see the ADR 0022 items below (worktree per Task, no-ff merge into the Work branch inside the environment, multi-repository). Still open: the verification gate on the integrated HEAD (ADR 0018 point 6) and a per-checkout lock for two Works sharing nothing (not needed while one Work integrates serially)
- [x] Wire `TaskExecution` in `src/main.ts`: done in `src/task-execution.ts` (prompt, worktrees, integration, plan approval gate), capability gate for providers that cannot share a workspace, a Task whose Work is stopped goes back to `ready` (`running -> ready`). Still open: `maxParallelTasks` from the Profile (T22)
- [x] ADR 0022, git side: `GitCheckouts.worktree` (Task worktree on `overlord/task-<hex>-<hex>-<taskkey>`, cut from the Work branch, idempotent) and `GitCheckouts.integrate` (no-ff merge into the Work branch, conflict aborted and reported with its paths, dirty worktrees refused, worktree and branch removed after the merge); tests with real repositories in `test/git-checkouts.test.ts`
- [x] ADR 0022, integration wiring: the scheduler integrates a finished Task while its execution still holds its environment (before `release`), and `TaskGitIntegration` merges it into every ready checkout of the Work through `GitCheckouts.integrate`; tests `test/task-integration.test.ts`
- [x] ADR 0022, Task start: the scheduler prepares the Task's worktrees in its environment (`TaskExecution.prepare`, `TaskGitIntegration.prepare`) and the Task prompt tells the agent to work only there (the agent's cwd stays `/workspace`: confinement is by instruction, not enforced) (branch `overlord/task-<hex>-<hex>-<taskkey>`, cut from the Work branch when the Task starts), the integration command run inside the Work's environment, and the scheduler gating parallel Tasks on a workspace-sharing capability (Kubernetes without RWX and SSH run one Task at a time)
- [x] ADR 0022, parallel gate: `WorkspaceManager.sharesAcrossEnvironments` (directory provider: yes; PVC and SSH: absent, so one Task at a time) and `EnvironmentService.sharesWorkspace`; `startTasks` caps a Work to one Task unless its workspace is shared
- [x] Composition root: `src/task-execution.ts` (`createTaskExecution`, `taskKey`) wires the plan store, the Task prompt (goal, linked requirements, worktrees), worktrees and git integration into `ExecutionScheduler` in `src/main.ts`; with a plan whose Tasks are `ready`, the scheduler now runs them (`maxParallelTasks` still comes from the execution config, not yet from the Profile)
- [x] Plan approval gate: `TaskExecution.mayStart`; `createTaskExecution` runs a plan only when `decideStep(planMode, decision for the current plan revision)` proceeds, so an edit of the plan asks again and silence never starts it. Interim: the mode comes from the legacy `requirePlanApproval` flag until the Profile replaces the Binding (T22); approvals arrive through `POST /work/:id/decisions` with `step: plan` and the plan `revision`
- [x] Wire the decision into `ExecutionScheduler`: executions, session and lease per Task, parallel Tasks (see T23)
- [x] The `concurrency: "serial_per_work"` field of `PolicySet` is gone, and the global cap is `GlobalCapacityConcurrency`

### T21 Autonomy per step and approval event (ADR 0016)

- [x] Step modes (`auto | approve | off`), defaults, merge never `auto`, repository override, `decideStep`, reminder policy: pure domain in `packages/core/src/domain/autonomy.ts`, `test/autonomy.test.ts`
- [x] `requirePlanApproval` removed: publication (managed push/PR and the native git/gh tokens) follows the Profile's `publish` mode (`approve` needs the human decision, `off` never publishes); `src/approval.ts`, `test/plan-approval.test.ts`
- [x] The `pr` step is gated by its mode (`stepBlocked` in `src/approval.ts`): `create_pull_request` is refused when the Profile sets `pr` to `off`, or to `approve` without an approval recorded for `pr` on `/work/:id/decisions`; tests `test/step-gate.test.ts`, `test/plan-approval.test.ts`
- [x] `requireVerification` is a field of the Profile (`Profile.requireVerification`, editable on the Rules page); the global flag is gone; `test/checks.test.ts`, `test/profiles.test.ts`
- [x] The `requirements` step gates the plan: with `approve` (opt-in per Profile; the default is `auto`) a Work that has requirements starts no Task until the owner approves exactly that set (`requirementsRevision`: changes when a requirement is added, removed or reworded, not when marked done); `off` gates nothing; the Tasks panel shows Approve/Reject requirements; tests `test/task-execution.test.ts`, `test/work-plan-http.test.ts`
- [x] `approval.granted`/`approval.rejected` event: `SqliteApprovalRepository` (first decision per Work, step, target and revision wins) and `POST/GET /work/:id/decisions` (`src/step-decisions.ts`); tests `test/approvals-sqlite.test.ts`, `test/step-decisions.test.ts`
- [x] Console panel: `GET /work/:id/plan` (`src/work-plan-http.ts`, test `test/work-plan-http.test.ts`) and the Tasks panel on the Work page (`ui/src/pages/WorkTasks.tsx`) show the Tasks, requirements and whether the current plan revision waits; approve or reject posts the `plan` decision for that revision
- [x] Reminders for a plan waiting for approval (`src/approval-reminders.ts`, every 10 minutes from `src/main.ts`): once after the Profile's `reminderAfterMs`, then at most daily, as a `resource.comment` published straight through the Work's publisher; the wait per plan revision lives in `orchestration_approval_reminders`; test `test/approval-reminders.test.ts`
- [x] Linear adapter: a message that starts with `/approve` or `/reject` (optionally `plan` or `requirements`, then a note) in an Overlord agent session records the same decision, never reaches the agent as input and is answered in the session; only the ids in `Profile.approvers` may decide, a missing actor never does, and the revision decided is the one that waits (`src/approval-commands.ts`, `src/unified-linear.ts`; tests `test/approval-commands.test.ts`)
- [ ] Chat adapters (Slack) for the same commands; real Linear payloads (the actor id is read from the top-level `actor` of the webhook, not yet seen on a live `AgentSessionEvent`)

### T22 Profile and Intake rule (ADR 0017)

- [x] Profile and Intake rule model (`packages/core/src/domain/profiles.ts`: validation, `effectiveProfile`, `resolveIntake`, `agentAllowed`), versioned storage (`SqliteProfileRepository`) and admin API (`/profiles`, `/intake-rules`); tests `test/profiles*.test.ts`
- [x] Profile to route (first slice): `Profile.runtime` carries the Binding's environment lifecycle, session, post-execution and retention policies, and `snapshotProfile` resolves a Profile (and the rule that chose it, if any) into agent, workspace, environment and policies; the workspace is the first defined one (ADR 0017). Pure and not wired yet; tests in `test/profiles.test.ts`
- [x] Replace the Binding in routing: `Binding` is gone. `OrchestrationConfig` carries `profiles` and `intakeRules` (read from the Profile store on every load, never written to `orchestration.json`), `DeterministicRoutingPolicy` routes with `resolveIntake` + `snapshotProfile`, and `RouteSnapshot` records `profileId/profileVersion` and `ruleId/ruleVersion` instead of `bindingId/bindingVersion`. A manual start picks a Profile (`POST /work` `profileId`) or runs under a plain one; migration, channels, webhooks and schedules take a `profileId`. `PUT/DELETE /orchestration/bindings/:id` is removed (use `/profiles` and `/intake-rules`). The console Rules page is read-only for now: the Profile and rule editor is still open
- [x] Live read on running Works: the plan step's mode and `maxParallelTasks` come from the latest version of the Work's Profile (`liveProfilePolicies`, `TaskExecution.maxParallel`); the interim `requirePlanApproval` no longer decides it. A Work whose Profile is not stored (a manual start under the plain Profile) gets the defaults, so its plan waits for approval
- [x] Manual start picks a Profile (`POST /work` `profileId`)
- [x] The budget comes live from the Work's Profile (`TaskExecution.budget`): it counts every execution of the Work, Tasks included, and a spent budget starts no Task and moves the Work to `needs_attention` once the running ones end; test in `test/execution-scheduler-v3.test.ts`
- [x] Console editor for Profiles and intake rules on the Rules page (`ui/src/pages/ProfileEditor.tsx`); typed against the admin API, no UI test harness in the repo
- [x] Live read of the other steps' modes as they are gated: requirements, publish and pr read the Profile's latest version (`stepMode`, `liveProfilePolicies`)
- [x] The budget counts every execution of the Work, Tasks and correction Tasks included (`listExecutions(work.id)`)

### T23 Parallel execution and integration (ADR 0015, 0018)

- [x] Scheduler with parallel Tasks: global cap, per-Work limit (the Profile's `maxParallelTasks`), Codex lease per Task, shared budget; `test/execution-scheduler-v3.test.ts`
- [x] One workspace per Work shared by the Task environments, lease and session per Task, a git worktree per Task (ADR 0022)
- [x] Deterministic integration of Task branches, one at a time per checkout, conflict state; the PR gate compares the verification with the integrated HEAD
- [x] Retry of a Task that failed or is in conflict: `POST /work/:id/tasks/:taskId/retry` and a Retry button on the Task; it runs again in its own worktree and the Work leaves `needs_attention`

### T24 Requirements (design v3, section 5)

- [x] Requirement rows (id, text, open/done/waived) in `orchestration_requirements`; agent tools `propose_requirements` and `update_requirement` (done needs evidence or a linked check, waiving is the owner's); non-blocking warnings; tests in `test/requirements*.test.ts` and `test/requirement-tools.test.ts`
- [x] Owner side: approve or reject the requirements from the console and from Linear
- [x] Owner side: edit, mark done, waive or reopen a requirement from the console (`PATCH /work/:id/requirements/:requirementId`; changing one flags the Tasks that serve it, and a changed text asks for the requirements approval again when that step is `approve`)
- [ ] Owner side: the same from Linear
- [x] Editing a requirement flags the Tasks that serve it as `maybe_stale` (revision unchanged, nothing blocked)

### T25 Feedback signals (ADR 0021)

- [x] Feedback model (`domain/feedback.ts`: trusted-sender rule, `planCorrection` with coalescing, dedup by delivery and a cap) and `PullRequestFollower` using it when the engine has plans: trusted feedback becomes a correction Task, strangers never start work, the cap sets `needs_attention`; `feedbackOwners` in the execution config; tests `test/feedback.test.ts`, `test/pr-follow-tasks.test.ts`
- [x] The correction cap is read live from the Work's Profile (`maxFeedbackCorrections`, `ProviderHost.maxCorrections`); `maxFollowUps` of the config remains only as the fallback for a Work whose Profile is not stored; test in `test/pr-follow-tasks.test.ts`
- [x] Signals go through intake (`intent: "signal"`, no extra turn), attached to the Work owning the PR. A failing check whose annotated files belong to one done Task reopens it, otherwise one correction Task; it runs on the Work's branch after the coalescing window, gated by the `feedback` step (not `plan`); untrusted comments are kept and shown on the Work; agents are told to stop after the PR; tests `test/feedback-signals.test.ts`. Not tried against real GitHub: the App's webhook must be configured by hand (`docs/api.md`)
- [x] Trusted-sender rule, dedup and coalescing (above)
- [x] The legacy per-PR follow-up counter is gone: `PullRequestFollower` always works through the plan (`WorkPullRequest.followUps` removed, `ProviderHost.plans` required); `test/pr-follow.test.ts` now covers the webhook, signature, bots and unrelated PRs, the cap stays in `test/pr-follow-tasks.test.ts`

### T26 Agent registry (ADR 0019)

- [x] Agent, Skill and Tool/MCP entities with immutable versions and draft/active/retired lifecycle (`domain/registry.ts`, `SqliteRegistryRepository`); activation needs resolvable references; YAML import/export (all-or-nothing) and query by role, capability and runtime over `/registry/*`; tests `test/registry*.test.ts`
- [x] Console registry page (`ui/src/pages/Registry.tsx`): list agents, skills and tools by version and state, activate/retire, show YAML, import as drafts
- [x] A plan edit that assigns a registry agent to a Task is checked: the version must exist and be active and the Work's Profile must allow it (`src/task-agents.ts`, `edit_plan` answers `agent_not_allowed` as data); tests `test/task-agents.test.ts`, `test/edit-plan-tool.test.ts`
- [x] The scheduler runs a Task with its own agent: `TaskExecution.agent` returns the registry agent as an `AgentDefinition` (runtime, model, effort, `registry:<id>:<version>` instructions) for that run only, the stored Work keeps its route; the Codex lease follows the Task's runtime; `RegistryInstructions` reads the agent's text and skills; a draft, missing or no-longer-allowed agent fails the Task (`src/registry-agents.ts`, `test/registry-agents.test.ts`, `test/execution-scheduler-v3.test.ts`)
- [x] Playbooks live in the registry: a skill with a `match`; `execution.playbooks` is gone from the config (a file that still sets it is rejected). Registry agents already own `model` and `effort`, which become `AgentDefinition.settings` for the runtimes; agents defined in `orchestration.json` keep their own `settings`
- [ ] Per-Task agent on real runtimes (not tried)

### T27 Context and memory (ADR 0020)

- [x] Per-Task prompt assembly as a pure function (`domain/task-prompt.ts`: rules, Task, dependencies' outcomes, linked requirements, short Work, untrusted notes last) and `Task.outcome` set through `update_task`; tests `test/task-prompt.test.ts`
- [x] `buildTaskPrompt` is used when a Task execution starts (`createTaskExecution`, `src/task-execution.ts`)
- [x] Memory selection (`domain/memory.ts`): expiry, obsolete mark and a size cap (15% of `contextMaxChars`), newest first, repository-scoped; `PATCH /knowledge/:id`; tests `test/memory.test.ts`
- [x] Console page for notes (`ui/src/pages/Notes.tsx`, nav entry Notes): view, add, expire in 30 days, mark obsolete, delete, over the existing `/knowledge` API

---

## Execution order

1. T01, T02, T18
2. T03, T04, T05
3. T07, T09, T08
4. T06, T10, T12, T11
5. T13, T14, T15, T16, T17, T19
6. T20, T21, T22, T24, then T23, T26, T27, T25

## Progress log

| Date       | Task                      | Note                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ---------- | ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 2026-11-17 | —                         | Roadmap created from the initial analysis                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| 2026-11-17 | T01                       | 6 commits pushed directly to `main`. typecheck/lint ok, tests 114 pass/5 skip                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| 2026-11-17 | T02                       | HTTP e2e smoke + shared fixture, `/health` with counters, `typecheck` added to CI. 120 tests, 115 pass, 5 skip. Open: lease/backend in health, provider delivery in the smoke                                                                                                                                                                                                                                                                                                                                           |
| 2026-11-17 | T03                       | Drain + `release.mjs` + image tags. 121 tests, 116 pass. To be tried on a real release in an idle state                                                                                                                                                                                                                                                                                                                                                                                                                 |
| 2026-11-17 | T04                       | BEAES-6/16 regression tests, `diagnoseRecovery` + recovery UI. 124 tests, 119 pass. UI not tried by hand                                                                                                                                                                                                                                                                                                                                                                                                                |
| 2026-11-17 | T05                       | Reconciler + GitHub/Linear verify + endpoint/UI. 126 tests, 121 pass. Never tried on real providers                                                                                                                                                                                                                                                                                                                                                                                                                     |
| 2026-11-17 | T06                       | ClaudeCodeRuntime + agent selection + image. 130 tests, 125 pass. Not tried on real Claude                                                                                                                                                                                                                                                                                                                                                                                                                              |
| 2026-11-17 | T07-T10                   | Recipes/verification/gate, plan approval, browser MCP. 135 tests, 130 pass. Nothing tried live; see open points per task                                                                                                                                                                                                                                                                                                                                                                                                |
| 2026-11-17 | T11-T15                   | SSE/diff, PR follow via webhook, costs and budget, notes/playbooks/memory, GitHub issue and Slack channels, `docs/api.md`. 141 tests, 136 pass. Nothing tried on real providers; see open points                                                                                                                                                                                                                                                                                                                        |
| 2026-11-17 | T16-T19                   | Extractions (outbox, ports, images), security doc, ADRs, rename, publisher contracts, Docker CI job. Real-provider tests not done                                                                                                                                                                                                                                                                                                                                                                                       |
| 2026-11-17 | Harness review            | Minimal/revoked GitHub tokens, no `push_repository`; Claude Code trust boundary (verified with a proxy), layered prompt with per-turn state, playbooks as skills. 149 tests. Not tried with real models                                                                                                                                                                                                                                                                                                                 |
| 2026-11-17 | Environments              | Blueprint → derived image (`execution.blueprints`), env, shared package cache; verified with real Docker. Not done: snapshots with repositories, services, Docker-in-Docker, project secrets, blueprint in the repository. See `docs/guida/ambienti.md`                                                                                                                                                                                                                                                                 |
| 2026-11-18 | Providers                 | `Provider` contract (outbound/inbound) with GitHub, Linear, Slack as built-ins; generic webhook sources in `execution.webhooks` (HMAC, filters, template, idempotency, anti-replay). ADR 0006, `docs/guida/webhook.md`. Tested with real HTTP on a fixture; no real service tried. Not done: reply to the service for generic sources, grouping by resource, scheduled triggers, third-party plugins, UI                                                                                                                |
| 2026-11-18 | Schedules                 | `execution.schedules` (5-field UTC cron) as a provider with `start`; per-minute idempotency key, no recovery of missed times. 162 tests. Not done: time zone, recovery after shutdown, UI, result published to Slack/Linear                                                                                                                                                                                                                                                                                             |
| 2026-11-18 | Thread reply              | `reply.post` with destination pinned to the Work: Slack (thread) and GitHub issue by default, explicit for webhooks/schedules; GitHub idempotent via marker, Slack guarded. 167 tests. Never tried on real Slack/GitHub; progress messages are not forwarded, only the final result                                                                                                                                                                                                                                     |
| 2026-11-18 | Automations UI            | Automations page (providers with status/URL/activity, webhooks, schedules, channels) + `GET/PUT /automation`; `channels`/`webhooks`/`schedules` hot-editable, the rest of `execution` stays restart-only. 168 tests. Interface not tried in a browser (only typecheck and build)                                                                                                                                                                                                                                        |
| 2026-11-18 | UI review                 | Navigation by groups (Work, Configuration, Connections, Automatic start), "Environments" as its own page, "Linear Rules", "Job files", "Connections" with a Claude Code tab (credential saved 0600, never returned), "Getting started" checklist, rewritten descriptions. Removed the duplicate "Files and archives" tab. 170 tests. Interface not tried in a browser                                                                                                                                                   |
| 2026-11-18 | Guided flows              | Guided setup in 4 steps (engine, agent, environment, test with a non-destructive job) and progress strip + "what's needed from you" in every job (`workProgress`, tested pure function). Fixed a job failing due to legacy `configuration.image` with validation on save. 174 tests. Interface not tried in a browser; the "reviewer" role is only in the instructions, not enforced                                                                                                                                    |
| 2026-11-28 | Agent spawn               | Check before spawn (`GET /spawn-check`, panel in Environments): definition, permissions and credentials, image (present, up to date, with git/gh/node and the agent CLI), GitHub; all problems together with what to do. The derived image records the base it came from and is rebuilt if the base changes. 175 tests pass. Not done: automatic blocking of jobs with a failed check, per-repository environment, hot start                                                                                            |
| 2026-11-28 | Toolchain from repository | When a job is created that names a GitHub repository (URL in the text or rule hint) it reads go.mod, package.json, .python-version etc. with a read-only token and adds to the environment the fixed toolchain preset (Go, Python; Node is in the base). No command taken from the repository; the job keeps the extended environment; `execution.detectToolchains` to turn off. 181 tests pass. Not done: requested Python/Node version, Java/Rust, multiple repositories with different versions of the same language |
| 2026-11-28 | Linear context            | When the session is created the job also receives parent issue, sub-issues, relations, documents (issue and project), links and labels, as context text declared as data, limited to ~12,000 characters; 4 s maximum wait, no error blocks the start. 187 tests pass. Not done: comments beyond Linear's own, later replies, readiness check, plan in the session                                                                                                                                                       |
| 2026-12-29 | T25                       | PR signals through intake and the Team (ADR 0021). Also fixed: check runs sent by the App's bot were dropped. Not tried on real GitHub                                                                                                                                                                                                                                                                                                                                                                                  |
