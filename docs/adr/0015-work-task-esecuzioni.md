# 0015 Work, Task and executions: Tasks under the Work, parallel and isolated

Status: accepted (design v3, section 6 and 7). [0022](0022-worktree-per-task-nello-stesso-workspace.md) replaces
the per-Task workspace of point 5: the workspace stays one per Work.

## Context

Today a Work is the identity of one external resource and also the unit of everything else: one
flat plan (`update_work_plan`, up to 30 steps, replaced whole), one pending execution at a time
(`serial_per_work`, unique index `orchestration_one_pending_execution`), one workspace
(`orchestration_workspace_instances.work_id` UNIQUE), one agent session, and one JSON snapshot
overwritten by `saveWorkState`. A factory that decomposes a request and runs parts in parallel cannot
live inside those 1:1 links, and two writers on the same snapshot overwrite each other.

## Decision

1. **Task under the Work.** The Work stays the identity of the external resource
   `(integration, provider, resource.type, resource.id)`. A `Task` belongs to one Work and has an id,
   title, status (`pending | ready | running | done | failed | skipped`), `dependsOn` (other Tasks of the
   same Work), optional requirement ids and an optional agent. A Work with no plan has one implicit Task,
   so a simple request behaves as before.
2. **Ready rule.** A Task is `ready` when every dependency is `done` or `skipped`. A `failed` Task blocks
   its dependents (they stay `pending`) and sets the Work to `needs_attention`.
3. **Own tables and revisions.** Tasks and requirements are rows, not part of the Work snapshot. The plan
   has a revision; every change (add, update, remove) states the revision it expects and is rejected if
   stale (compare-and-set). The snapshot no longer carries the plan.
4. **One execution per Task.** `Execution` gets an optional `taskId`; an execution belongs to one Task.
   The scheduler drops `serial_per_work`: capacity is the global cap, a per-Work parallelism limit, the
   Codex login lease (ADR 0009) and the shared Work budget.
5. **Isolation per Task.** Each Task has its own session (resume handle), branch and checkout cut from the
   Work's branch when it starts (integration is ADR 0018). `orchestration_workspace_instances` and the
   environment lease key move from `work_id` to the Task.
   No Task starts while a turn of the Work itself (an execution without `taskId`) is queued or running.
   The plan holds delegated work only: an agent's own checklist stays in its runtime.
6. **No direct messaging between agents.** They cooperate only through the Work's state (plan, Task
   outcomes, requirements).

## Consequences

- Concurrent writes to a Work no longer overwrite each other; stale plan edits fail with a clear error.
- The `update_work_plan` tool is replaced by plan operations; agents learn the new tool.
- The `UNIQUE(work_id)` workspace constraint, the pending-execution index and the per-Work session
  uniqueness change; there is no migration (new project, AGENTS.md).
- Parallel Tasks multiply cost and Pod count: the budget and the per-Work limit are the guard rails.
- Same-file edits by parallel Tasks surface as merge conflicts at integration, not at planning.
