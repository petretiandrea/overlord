# Design v3: the AI software factory (outline)

Delta over [design-v2](design-v2.md). v2 stays the description of what is implemented; this document
describes the target. Status: **outline**. Each section lists the decisions already taken (from the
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
Each step has an autonomy mode (section 3). To write: state machine of the Work and of a Task, with
`waiting` and `needs_attention`.

## 3. Autonomy and approvals

- Per-step mode `auto | approve | off` for requirements, plan, task execution, publish, PR, merge, feedback reaction.
- Merge is always human. Defaults: approve on requirements and plan; auto on execution and publish;
  PR auto only with passed verification.
- One approval event (`approval.granted` / `approval.rejected`) across console, Linear and chat; no implicit approval.
- To write: event schema, reminder policy, how the Profile overrides defaults.

## 4. Intake, Profile, Intake rule

- The Binding is replaced by a **Profile** (autonomy per step, budget, allowed agents, default coordinator,
  default environment) and an **Intake rule** (when it triggers and which Profile applies).
- A manual start picks a Profile directly. Per-repository overrides attach to the Profile.
- To write: schemas, precedence, what is snapshotted into a Work and what can change while it runs (budget, autonomy).

## 5. Requirements

- Lightweight: the agent drafts, the owner approves via the `requirements` step. A requirement has an id,
  text and status (`open | done | waived`); no revisions, no mandatory format, optional linked checks.
- Editing a requirement flags the plan as maybe stale; it never blocks. Linear data stays context.
- To write: table, tool surface, the warning rules.

## 6. Plan and Tasks

- A Task is session-sized, with `dependsOn`, status `pending | ready | running | done | failed | skipped`,
  optional requirement ids and an optional agent. A Work with no plan has one implicit Task.
- The plan is edited with add/update/remove operations and compare-and-set on the revision.
- A failed Task blocks dependents and sets `needs_attention`. Linear gets a summary; sub-issues are optional and off.
- To write: tables, operations, the tool replacing `update_work_plan`, `Execution.taskId`.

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

| ADR  | Decision                                                                                                                                                           |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 0015 | [Work, Task and executions](../adr/0015-work-task-esecuzioni.md): Tasks under the Work, parallel executions, per-Task branch, checkout and session                 |
| 0016 | [Autonomy per step](../adr/0016-autonomia-per-passo.md): per-step mode, single approval event; merge always human                                                  |
| 0017 | [Profile and Intake rule](../adr/0017-profilo-e-regola-di-ingresso.md) replace the Binding                                                                         |
| 0018 | [Integration of Task branches](../adr/0018-integrazione-branch-task.md): Integration of Task branches: deterministic, one at a time, conflicts never auto-resolved |
| 0019 | [Agent registry](../adr/0019-registry-agenti.md): Agent registry: versioned entities, files as import/export, DB as execution source                               |
| 0020 | [Context and memory](../adr/0020-contesto-e-memoria.md): Memory is untrusted hints; three context layers                                                           |
| 0021 | [Feedback signals](../adr/0021-segnali-di-feedback.md): Feedback signals as events; trusted-sender rule                                                            |

## Left open

The platform's remaining technical requirements are unknown: the Linear project description is cut off
after "Environment management". Continuous delivery and continuous improvement are out of scope.
