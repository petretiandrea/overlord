# 0005 Publication controls: verification and approval

**Context.** There must be a guarantee that published code has been verified and, if required,
approved.
**Decision.** `run_verification` runs administrative commands and records the outcome with the SHA;
with `requireVerification`, managed push and PRs are denied without a verification on the latest
commit. With the `publish` step of the Profile set to `approve` (formerly the `requirePlanApproval` flag), the GitHub tokens for native `git`/`gh` are also denied until a
human approves.
**Consequences.** Without plan approval, the gate does not cover native `git push`/`gh pr create`,
and approval governs publication, not local changes in the isolated workspace.
