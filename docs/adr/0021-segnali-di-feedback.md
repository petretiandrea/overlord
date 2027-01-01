# 0021 Feedback signals are events; only trusted senders start work

Status: accepted (design v3, section 11). Replaces the earlier `PullRequestFollower` behaviour.

As built: the trusted senders are CI and the logins in `feedbackOwners`; with none configured, the repository's
owners, members and collaborators (point 6).

## Context

`PullRequestFollower` turns review, comment and failed `check_run` events on PRs opened by Overlord into
follow-up turns, bounded per PR by `maxFollowUps` (default 3), keyed `github:<delivery>`. It ignores bots
only. Exceeding the limit is silently ignored. A comment from any user on a public repository becomes
agent input, which is a prompt-injection path.

## Decision

1. **Scope of v1.** Signals on the PR only: failed CI, reviews, human comments. Production incidents and
   errors are out of scope (continuous improvement), but the model accepts other sources without change.
2. **A signal is an ordinary event.** It goes through the Intake rule and Profile like a Linear event and
   attaches to the Work that owns the PR. There is no special follow-up path.
3. **Effect on the plan.** A signal creates or reopens a correction Task with the signal text as context.
   A failed check reopens the Task that touched those files when that is clear, otherwise creates a new
   one. Requirements never change by themselves.
4. **Limits.** The cap moves into the Profile and applies per Work; the Work budget counts correction
   Tasks. At the cap the Work goes to `needs_attention` with the reason, never silently ignores.
5. **Autonomy.** Reacting to a signal is the `feedback` step (ADR 0016), `auto` by default, adjustable in
   the Profile. Merge stays human.
6. **Trusted senders.** Only the authenticated owner and CI start work. A comment by anyone else is
   untrusted context attached to the Work and never starts work.
7. **Dedup and coalescing.** The same delivery never creates two Tasks (`github:<delivery>`); close
   signals on one PR coalesce into one correction Task.

8. **End of the PR.** A merged or closed PR gets no more signals. When every PR of a Work has ended, the Work
   is completed once nothing of it runs. The tracker is not touched.

## Consequences

- `maxFollowUps` and `PullRequestFollower` are replaced; the per-PR counter on `pullRequests[]` goes away.
- Signals from non-owners are visible in the Work but cost nothing.
- New sources (a monitoring tool) are another event type behind the same intake.
