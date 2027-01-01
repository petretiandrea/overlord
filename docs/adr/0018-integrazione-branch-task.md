# 0018 Integration of Task branches: deterministic, one at a time, conflicts never auto-resolved

Status: accepted (design v3, section 8). Builds on [0015](0015-work-task-esecuzioni.md); point 2 is clarified by
[0022](0022-worktree-per-task-nello-stesso-workspace.md).

## Context

Today a checkout has one dedicated branch per Work (`overlord/work-<id>-<id>`) that the agent publishes
with `create_pull_request` or a managed push; `publishedHead` records the last published HEAD. With
parallel Tasks (ADR 0015), each works on its own copy and their results must come together in what
ends up in the pull request, and verification must judge that combined result.

## Decision

1. **One PR per repository** (per checkout), opened from the Work's branch. Task branches
   (`overlord/work-<id>/task-<id>`) are internal and are never published.
2. **Isolated checkout per Task**, cut from the Work's branch at the moment the Task starts (git
   worktree or local clone; no extra network cost).
3. **Overlord integrates, not an agent.** When a Task finishes, the controller merges its commits into the
   Work's branch, one Task at a time per checkout (a lock per checkout, so no races). Agents never decide
   when or how to integrate.
4. **Conflict = a merge git cannot do.** On conflict the Task goes to `conflict`, the Work to
   `needs_attention` and nothing is merged. Overlord never resolves conflicts in files by itself. Files
   touched by two Tasks are only a non-blocking warning at planning time.
5. **Retry is a new turn.** The Task restarts from the updated Work branch with the conflict message as
   input, started by the owner or by the coordinator agent. The same holds after any failed attempt whose agent
   ran, automatic retries included: its commits and uncommitted files are saved on a local
   `<task branch>-attempt-<n>` branch, named in the prompt, and the worktree is made anew. A stopped (canceled)
   attempt is picked up where it was.
6. **Verification on the integrated result.** `run_verification` still records an outcome with the SHA;
   the gate before the PR (`pr` step, ADR 0016) looks at the Work branch HEAD after integration. If
   integration changes the HEAD after a verification, it must be rerun. Verification inside a Task runs on
   the Task's worktree, for the agent's own work, and does not satisfy the gate. After each merge Overlord
   itself verifies the Work branch of every repository the Task changed, before the next merge. A failure
   adds a correction Task (one at a time; not a plan edit, so an approval stands), which is verified again
   when it is merged. These rounds share the Work's correction cap with feedback (ADR 0021); past it the
   merged Task fails and the Work needs attention. A check that cannot run is recorded on the execution and
   left to the gate.
7. **Multiple repositories.** Integration and PR are per checkout. A Task touching several repositories
   is `done` only when integrated in all of them.
8. **`publishedHead`** is tracked per checkout on the Work's branch, as today.
9. **A finished plan is published by one turn of the Work.** Tasks never push. When the last planned Task
   succeeds, Overlord queues a turn that checks the combined result, pushes and opens the PR with the usual
   tools and gates. It stays due until such a turn succeeds, so a retry of the Work asks again. Signal Tasks
   (ADR 0021) push by themselves and do not ask for one.

## Consequences

- The managed push and PR publisher act on the Work branch only; Task branches never reach the remote.
- Parallelism has a visible cost: conflicts surface at integration and need a retry.
- Integration is deterministic and testable without a real model; a fake git repository covers it.
- Same-file edits are not forbidden, only possibly expensive.
