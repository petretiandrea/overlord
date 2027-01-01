# How a Work runs

A Work goes through the same steps whatever started it. Each step has an **autonomy mode** set by the Work's Team:
`auto` (Overlord goes on alone), `approve` (it waits for you) or `off` (the step does not happen).

```mermaid
flowchart LR
  REQ[Request] --> R[Requirements]
  R --> P[Plan]
  P --> T[Tasks run]
  T --> I[Integration]
  I --> V[Verification]
  V --> PR[Pull request]
  PR --> F[Feedback]
  F -. correction Tasks .-> T
  PR --> M[Merge: always human]
```

| Step           | What happens                                                                                              | Default mode |
| -------------- | --------------------------------------------------------------------------------------------------------- | ------------ |
| `requirements` | The coordinator writes what must be true at the end. You can edit, waive or approve each one.             | `auto`       |
| `plan`         | The coordinator splits the Work into Tasks, with an agent and dependencies for each.                      | `approve`    |
| `execution`    | Ready Tasks run, each in its own worktree and session, in parallel up to the Team's `maxParallelTasks`.    | `auto`       |
| `publish`      | Branches are pushed. With `approve`, pushes, PRs and the GitHub token for native `git`/`gh` are refused until you decide. | `auto` |
| `pr`           | The pull request is opened. `auto` only behind a passed verification when the Team requires one.          | `auto`       |
| `feedback`     | Review comments and failing checks from trusted people become correction Tasks.                           | `auto`       |
| `merge`        | Always a person. It cannot be set to `auto`.                                                               | `approve`    |

You decide from the Work page in the console, from Linear (`/approve plan`, `/reject publish <note>` or the buttons
of the agent session, only by the Team's approvers), or with `POST /work/{id}/decisions`. Nothing is approved by
silence: a waiting Work gets a reminder after the Team's `reminderAfterMs` (24 hours by default), then at most one a
day.

## The state of a Work

```mermaid
stateDiagram-v2
  [*] --> open
  open --> in_progress: first Task starts
  in_progress --> waiting: a step waits for you,<br/>or the agent asked you something
  waiting --> in_progress: approval, reply, new input, PR feedback
  in_progress --> needs_attention: Task failed or in conflict,<br/>budget exceeded, delivery uncertain
  needs_attention --> in_progress: retry
  in_progress --> completed: PRs merged, or closed by you
  waiting --> completed: closed by you, or closed after waiting too long
  open --> canceled
  in_progress --> canceled
  waiting --> canceled
  needs_attention --> canceled
  completed --> in_progress: reopened by a new message
```

The console Board groups Works by what they need: running, waiting for you, needing attention, done. The line at the
top of a Work says what is needed from you right now.

A Work that waits for you for longer than `execution.closeWaitingAfterMs` (7 days by default) is completed; the
tracker is not touched. A new message on its issue or thread reopens it. If its Workspace was released in the
meantime ([Operations](operations.md#workspace-retention)), the repositories are cloned again and the conversation is
rebuilt from Overlord's history.

## The state of a Task

```mermaid
stateDiagram-v2
  [*] --> pending
  pending --> ready: every dependency done or skipped
  ready --> running: the scheduler grants a slot
  running --> done: integrated into the Work branch
  running --> failed: attempts exhausted
  running --> conflict: integration failed
  failed --> ready: retry
  conflict --> ready: retry from the updated Work branch
  pending --> skipped
  ready --> skipped
  failed --> skipped
  conflict --> skipped
```

A failed or conflicting Task blocks the Tasks that depend on it; a skipped one satisfies them. A retried Task is told
what went wrong and starts again from fresh worktrees.

## Executions, retries and limits

- Each attempt is an **execution**. It holds a lease that it renews while it runs (`execution.leaseMs`); a lease that
  expires means the attempt is lost and the Task is retried.
- Transient failures are retried up to `execution.maxAttempts` with exponential backoff from `execution.retryBaseMs`.
  Failures that another attempt cannot fix, such as a refused permission or an invalid environment, are not retried.
- An execution that runs longer than `execution.runTimeoutMs` is stopped.
- At most `execution.maxConcurrent` executions run at once across the controller; Codex executions also take the
  Codex login lease one at a time.
- A Team's **budget** caps tokens, cost, executions and minutes per Work; a Work that exceeds it needs your attention.

## Integration and pull requests

Every Task works on its own branch in its own git worktree inside the Work's Workspace. When a Task ends, Overlord
merges it into the Work branch, one Task at a time. The pull request is opened from the Work branch, with every Task
in it. See [ADR 0018](../adr/0018-integrazione-branch-task.md) and [ADR 0022](../adr/0022-worktree-per-task-nello-stesso-workspace.md).

With the Team's `requireVerification`, the pull request is refused until the environment's `verify` commands have
passed on the latest commit. Overlord runs them itself on a fresh clone of `HEAD`, so what the agent claims does not
count. See [Agents](agents.md#setup-and-verification).

## Feedback

When the GitHub webhook is set up, Overlord follows the pull requests it opened. A review or comment from the owner (a GitHub
login listed in `execution.feedbackOwners`, or a member of the repository when the list is empty) or a failing check of the repository's CI becomes a correction Task;
signals that arrive within two minutes go into one Task. Anyone else's comment is kept on the Work as untrusted
context and starts nothing. Beyond the Team's `maxFeedbackCorrections` the Work needs your attention. When the pull
request is merged or closed, the Work ends. See
[Webhooks and schedules](webhooks-and-schedules.md) and [ADR 0021](../adr/0021-segnali-di-feedback.md).

## Context the agent gets

- The request and, for Linear, what surrounds the issue: parent, sub-issues, relations, documents, links and labels.
- The Work's requirements, plan and the outcome summaries of earlier Tasks.
- The repository rules (`AGENTS.md`, `CLAUDE.md`) read from the default branch through the GitHub API, never from a
  checkout the agent can edit.
- Skills from the registry that match the request, loaded on demand.
- Notes the agent left on earlier Works of the same repositories.

What the agent can reach is limited on purpose; [Security](security.md) has the details.
