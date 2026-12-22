# Design v3: the AI software factory (draft)

Delta over [design-v2](design-v2.md). v2 stays the description of what is implemented; this document
describes the target. Status: **draft**: sections 2 to 6 are specified, the others are still outlines. Each section lists the decisions already taken (from the
Linear wayfinder map "target architecture spec for the AI software factory") and what the full text must
still specify. Sections are written one at a time; a section is done when an agent could implement it
without making a design decision.

Vocabulary: [GLOSSARY](../../GLOSSARY.md). No migration or compatibility layer with the v2 engine.

## 1. Principles and audit

- Evolve Overlord, auditing every area against the factory flow (keep, extend, replace).
- The Work stays the identity of one external resource, but workspace, session and execution stop being 1:1 with it.
- Overlord owns the plan and Tasks; Linear is a publisher. New concepts live in `packages/core`.
- To write: the per-area verdict table (outbox and reconciler kept; port extended; intake, execution,
  persistence, tools and console extended; Work model and scheduler partly replaced).

## 2. Flow

Request → requirements → plan (Tasks) → execution (parallel) → integration → verification → PR → feedback.
Each step has an autonomy mode (section 3).

### Work status

The existing statuses stay: `open | in_progress | waiting | completed | failed | canceled | needs_attention`.
What changes is what drives them:

| From              | To                | When                                                                                                            |
| ----------------- | ----------------- | --------------------------------------------------------------------------------------------------------------- |
| `open`            | `in_progress`     | the first Task starts running                                                                                   |
| `in_progress`     | `waiting`         | a step in `approve` mode is waiting for the owner, or every runnable Task is done and the next step needs input |
| `waiting`         | `in_progress`     | `approval.granted`, new input, or a signal (section 11)                                                         |
| `in_progress`     | `needs_attention` | a Task `failed` or in `conflict`, the budget or a cap is exceeded, a delivery is uncertain                      |
| `needs_attention` | `in_progress`     | the owner or the coordinator retries a Task; recovery is as in v2 (evidence required)                           |
| any open state    | `completed`       | the PRs are merged by a human or the owner closes the Work                                                      |
| any open state    | `canceled`        | the owner cancels; running executions are cancelled                                                             |

A Work never leaves `waiting` by silence (ADR 0016); a reminder is sent instead.

### Task status

`pending → ready → running → done`, with `failed`, `conflict` and `skipped` as exits:

- `pending → ready` when every `dependsOn` Task is `done` or `skipped` (ADR 0015).
- `ready → running` when the scheduler grants a slot (section 7).
- `running → done` when the Task is integrated in every checkout it touched (section 8).
- `running → failed` when the execution fails beyond `maxAttempts`.
- `running → conflict` when integration fails; a retry is a new turn from the updated Work branch and
  returns the Task to `ready`.
- `failed`/`conflict → ready` on retry; any non-`done` Task → `skipped` by the owner or the coordinator.
- A `failed` or `conflict` Task blocks its dependents (they stay `pending`); `skipped` satisfies them.

## 3. Autonomy and approvals

- Per-step mode `auto | approve | off` for requirements, plan, task execution, publish, PR, merge, feedback reaction.
- Merge is always human. Defaults: approve on requirements and plan; auto on execution and publish;
  PR auto only with passed verification.
- One approval event (`approval.granted` / `approval.rejected`) across console, Linear and chat; no implicit approval.

### Approval event

`approval.granted` and `approval.rejected` carry `{ work_id, step, target, revision?, actor, note?, at }`.
`step` is one of `requirements | plan | execution | publish | pr | feedback | merge`; `target` is a Task id
when the step applies to one Task; `revision` is the requirements or plan revision approved. The event is
idempotent per `(work_id, step, target, revision)`: a second grant is ignored. A rejection with a note
starts a new turn with the note as input. Console, Linear (a comment or a status change on the issue) and
chat are adapters; each maps its native gesture to the event and none keeps approval state of its own.

### Reminders

A Work in `waiting` for approval is reminded once after a configurable delay (Profile, default 24 hours)
and then at most daily, through the channel the Work came from. There is no timeout that approves or
rejects.

### Modes and the Profile

The mode of a step is read live from the Work's Profile (section 4), with the repository override applied
when the step concerns one repository (`publish`, `pr`). The defaults of ADR 0016 apply when the Profile
omits a step. `merge` rejects `auto` at validation time.

## 4. Intake, Profile, Intake rule

- The Binding is replaced by a **Profile** (autonomy per step, budget, allowed agents, default coordinator,
  default environment) and an **Intake rule** (when it triggers and which Profile applies).
- A manual start picks a Profile directly. Per-repository overrides attach to the Profile.

### Schemas

```text
Profile        { id, name, version, autonomy: { <step>: auto|approve|off },
                 budget, allowedAgents: [agentId | role], coordinator: agentId,
                 defaultEnvironment: environmentId,
                 reminderAfter, maxFeedbackCorrections,
                 repositories?: { "<owner>/<repo>": { autonomy?, environment? } } }
IntakeRule     { id, version, enabled, integrationId,
                 match: { project?, team?, attributes? }, priority,
                 profileId, repositoryHints? }
```

Profiles and rules are versioned like other admin config; a new version is created on every change.

### Resolution

1. An event matches the enabled rules of its integration; the most specific rule wins (project, then team,
   then attributes), then the higher `priority`. No match is `unroutable`, as today.
2. The Work records `profileId`, `profileVersion`, and `ruleId` (audit only; routing is never re-evaluated).
3. A manual start from the console names a Profile and optional repositories and skips rules.

### Snapshot and live reads

Fixed at start: allowed agents, coordinator and default environment. Read live from the current Profile
version: autonomy per step, budget, reminder delay and the feedback cap. A Profile change applies to
running Works at their next decision, never mid-execution.

## 5. Requirements

- Lightweight: the agent drafts, the owner approves via the `requirements` step. A requirement has an id,
  text and status (`open | done | waived`); no revisions, no mandatory format, optional linked checks.
- Editing a requirement flags the plan as maybe stale; it never blocks. Linear data stays context.

### Table

`requirements(id, work_id, text, status, source, created_at, updated_at)` with `status` in
`open | done | waived`. `source` is `agent`, `owner` or `checklist` (an existing `- [ ]` list in the
request). Ids are stable per Work. A Task lists the requirement ids it serves (`task_requirements`).
`checks` are optional: `requirement_checks(requirement_id, verification_ref)` points to a command of
`run_verification` or a recorded verification.

### Tools (agent side)

- `propose_requirements(items[])`: replaces the open proposal; with the `requirements` step in `approve`
  mode the Work moves to `waiting`.
- `update_requirement(id, text?, status?)`: an agent may set `done` only with an evidence note; `waived`
  needs the owner.
- `link_requirement_check(id, verification_ref)`.

### Rules

- Drafting starts from an existing checklist when there is one, otherwise from the request and the
  Linear context.
- Editing a requirement after approval flags the plan and its Tasks as "maybe stale"; nothing is blocked
  and the next turn sees the flag.
- Advice only: statements should be verifiable (EARS-style is recommended). The only warnings are
  non-blocking: empty text, no linked check on a requirement the agent marks `done`.
- A requirement is never closed by an LLM judgement alone; `done` needs a passing check or an owner/agent
  note. The existing `requireVerification` gate (now the precondition of the `pr` step) is unchanged.

## 6. Plan and Tasks

- A Task is session-sized, with `dependsOn`, status `pending | ready | running | done | failed | skipped`,
  optional requirement ids and an optional agent. A Work with no plan has one implicit Task.
- The plan is edited with add/update/remove operations and compare-and-set on the revision.
- A failed Task blocks dependents and sets `needs_attention`. Linear gets a summary; sub-issues are optional and off.

### Tables

- `plans(work_id, revision, updated_at)`: one row per Work; `revision` is an integer incremented by every change.
- `tasks(id, work_id, title, status, depends_on, agent_ref, notes, attempts, flags, created_at, updated_at)`:
  `depends_on` is a list of Task ids of the same Work, validated acyclic on every change; `agent_ref` is an
  agent id and version from the registry (section 9), empty meaning the coordinator; `flags` carries
  `maybe_stale`. Ids are stable.
- `executions.task_id` is optional and refers to `tasks.id`; an execution belongs to one Task.
- A Task has a free-text checklist for the agent's own use (`notes`), outside the graph.

### Plan operations (agent tool `edit_plan`, replaces `update_work_plan`)

One call carries `expected_revision` and a list of operations: `add_task`, `update_task`, `remove_task`,
`set_depends_on`, `set_agent`. The call is rejected as a whole with `stale_revision` and the current plan
when `expected_revision` differs. A running Task cannot be removed, only cancelled; removing a Task other
Tasks depend on is rejected. A Work with no Tasks has one implicit Task created on first execution.

### Rules

- Tasks are session-sized; the planner is told so and a Task over a configured size hint is a warning only.
- Plan approval (`plan` step) covers the Tasks, dependencies and proposed agents; editing the plan after
  approval returns the step to its mode for the changed Tasks only.
- Linear receives a summary with Task titles and statuses on progress updates; sub-issues per Task are an
  opt-in Profile switch, off by default.

## 7. Multi-agent orchestration

- Tasks run in parallel, each with its own execution, branch, checkout and session. Agents cooperate only
  through the Work's state. Limits: global cap, per-Work parallelism, one Codex Task at a time (ADR 0009), one shared budget.
- Validated by the prototype on branch `prototype/multi-agent-delegation`.
- To write: scheduler changes (replacing `serial_per_work`), workspace and lease keys, budget accounting.

## 8. Integration and PR

- One PR per repository from the Work's branch; Task branches are internal. Overlord integrates
  deterministically at Task end, one at a time. Conflict = failed git merge, retried as a new turn from the
  updated branch, never auto-resolved. The verification gate looks at the integrated HEAD.
- To write: branch naming, `publishedHead`, per-checkout integration, worktree layout.

## 9. Agent registry

- Agent, Skill/Playbook and Tool/MCP are versioned, referenceable entities (`draft | active | retired`),
  importable and exportable as files, queryable by role and capability. The plan proposes each Task's agent,
  limited by the Profile. Logins stay in Connections.
- To write: schemas, file format, resolution of references, how MCP servers are registered.

## 10. Context and memory

- Three layers: rules, memory (untrusted hints), Work context. A Task gets minimal context; the rest is read on demand.
- Memory per repository plus global, console page, optional expiry, size cap. No compaction or code index of our own.
- To write: prompt assembly per Task, the injected-notes cap.

## 11. Feedback loop

- PR signals only in v1. Each signal is an ordinary event through intake rule and Profile, attached to the
  Work owning the PR, and creates or reopens a correction Task. The cap moves into the Profile; exceeding it
  sets `needs_attention`. Only the owner and CI trigger work; others are untrusted context.
- To write: event mapping, dedup and coalescing, replacement of `PullRequestFollower`.

## 12. Persistence and console

- The Work snapshot is split: Tasks, requirements and plan revisions get their own tables.
- To write: schema, the console views (plan, requirements, approvals, registry, memory, Profiles).

## ADRs (0015 to 0021, proposed)

| ADR  | Decision                                                                                                                                           |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0015 | [Work, Task and executions](../adr/0015-work-task-esecuzioni.md): Tasks under the Work, parallel executions, per-Task branch, checkout and session |
| 0016 | [Autonomy per step](../adr/0016-autonomia-per-passo.md): per-step mode, single approval event; merge always human                                  |
| 0017 | [Profile and Intake rule](../adr/0017-profilo-e-regola-di-ingresso.md) replace the Binding                                                         |
| 0018 | [Integration of Task branches](../adr/0018-integrazione-branch-task.md): deterministic, one at a time, conflicts never auto-resolved               |
| 0019 | [Agent registry](../adr/0019-registry-agenti.md): versioned entities, files as import/export, DB as execution source                               |
| 0020 | [Context and memory](../adr/0020-contesto-e-memoria.md): three layers, memory is untrusted hints                                                   |
| 0021 | [Feedback signals](../adr/0021-segnali-di-feedback.md): signals are events, trusted-sender rule                                                    |

## Left open

The platform's remaining technical requirements are unknown: the Linear project description is cut off
after "Environment management". Continuous delivery and continuous improvement are out of scope.
