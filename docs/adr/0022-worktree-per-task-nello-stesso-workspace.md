# 0022 One workspace per Work; each Task works in a git worktree of it

Status: proposed. Clarifies [0018](0018-integrazione-branch-task.md) point 2 and
[0015](0015-work-task-esecuzioni.md); supersedes the per-Task workspace directories introduced while implementing T23.

## Context

ADR 0018 says each Task has an isolated checkout cut from the Work's branch ("git worktree or local clone").
The first implementation gave each Task its own workspace directory and its own environment. That made the
merge impossible to run safely: all git runs inside isolated compute (`checkoutScript`, never on the
controller), and an environment sees only its own workspace, so no environment could see both the Task's
checkout and the Work's. Running git on the controller over files an agent wrote (hooks, config) is a
security risk the project avoids. Kubernetes cannot share a volume between Pods either (no RWX, ADR 0008).

## Decision

1. **One workspace per Work.** The Work's workspace and its checkouts stay as today.
2. **A Task works in a git worktree of the Work's checkout**, inside that same workspace
   (`overlord/task-<hex>-<hex>-<taskkey>` branch, never pushed), cut from the Work branch HEAD when the
   Task starts.
3. **One environment per Task execution** (lease, allocation and session stay keyed by Task) that mounts the
   Work's workspace. The agent of a Task works only in its worktree. Where the workspace cannot be shared
   (point 5) Tasks take turns, so a Task takes the Work's own environment when no allocation is using it, instead
   of starting compute beside the idle one; when the Work's environment is busy it gets compute of its own.
4. **Integration runs inside an environment**, as all git does: the controller runs an integration command in
   the Work's environment, which sees the Work branch and every Task branch. One Task at a time per Work.
5. **The workspace is shared only where the backend can share it** (a local directory mounted by several
   containers). A provider that cannot (Kubernetes without RWX, SSH) declares it by capability and runs one
   Task at a time; the scheduler decides on that capability, never on the backend key (ADR 0007).

## Consequences

- No git on the controller and no new backend contract; the integration command is a script like
  `checkoutScript`, with the same hardening flags.
- Agents of one Work share a directory tree but each writes only its own worktree. They already share a trust
  domain (same Work, same repositories and credentials).
- The per-Task workspace directories, `task_id` on workspace rows and `workspace(workId, taskId)` are removed;
  keys by Task remain for lease, allocation, session and execution.
- Parallel Tasks on Kubernetes and SSH stay unavailable until a provider can share a workspace.

## Update: parallel Tasks inside one environment

A backend whose commands run side by side (capability `concurrentExec`, today Kubernetes) lets the Work's one
environment serve several executions at once, when the Work's lifecycle is `per_work`. The workspace is already
there (the Pod mounts it), and each Task keeps its own worktree, so Tasks run in parallel without a second Pod.
The environment goes idle with the last execution; cancelling one execution never stops the compute the others
use. The CPU and memory of the Pod are shared by all of them, so `agents.resources` should be sized for the
parallelism wanted (`maxParallelTasks`). Other backends keep one environment per Task, or take turns.
