# 0016 Autonomy per step and one approval event

Status: accepted (design v3, section 3). Extends [0005](0005-controlli-pubblicazione.md).

As built: `execution` and `merge` are accepted as steps but gate nothing (Overlord never merges); a passed
verification before a PR is required only when the Profile sets `requireVerification`; approvals from Linear are
limited to the Profile's `approvers`.

## Context

Human control today is two global flags in `ExecutionConfig`: `requirePlanApproval` (blocks
publication until a human approves the plan) and `requireVerification` (blocks PRs without a passing
verification on the current HEAD). They apply to every Work, say nothing about requirements, Tasks or
merge, and approval is a console action tied to the plan. A factory needs the owner to choose, per
step, how much to trust the agents, and to approve from wherever they are (console, Linear, chat).

## Decision

1. **A mode per step.** Each step has a mode `auto | approve | off`: `requirements`, `plan`,
   `execution` (running Tasks), `publish` (pushing the Work's branch), `pr`, `feedback` (reacting to a
   PR signal, ADR 0021) and `merge`.
   - `auto`: the step proceeds on its own.
   - `approve`: the Work waits (`waiting`) until the owner approves.
   - `off`: the step is not run.
2. **Merge is always human.** `merge` accepts only `approve` or `off`; it is not configurable to `auto`.
3. **Defaults.** `approve` on `plan`; `auto` on `requirements`, `execution` and `publish` (requirements
   approval is opt-in per Profile); `pr` is
   `auto` only when a verification passed on the current HEAD (the `requireVerification` gate is kept and
   becomes the precondition of `pr`); `feedback` is `auto`.
4. **Where the mode lives.** In the Profile (ADR 0017), with per-repository overrides. More autonomy is
   granted per Profile or repository, never globally. The two global flags are removed.
   - An override may set only `publish` and `pr`, the steps that concern one repository; a Profile that
     overrides another step is rejected.
   - Each repository of a Work is gated by its own mode (its override, else the Profile, else the default).
     `publish: off` denies that repository its GitHub credentials, and with them push, and its PR; the other
     repositories of the Work are unaffected.
   - There is one `publish` and one `pr` approval per Work. The owner is asked to approve publishing when
     any attached repository resolves to `approve`; an approval never lifts `off`.
5. **One approval event.** Approving or rejecting is one event, `approval.granted` or
   `approval.rejected`, naming the Work, the step and, for requirements and plan, the revision approved.
   Console, Linear and chat are adapters that emit it; there is no per-channel approval logic.
   An approved plan starts no turn of the coordinator: the scheduler runs its Tasks, and the note of the
   approval goes into their prompts. A rejection starts a turn, so the plan can be revised.
6. **No implicit approval.** Silence is never consent: a Work waiting for approval stays in `waiting`
   and the owner is reminded. A change to what was approved (a requirement, the plan) returns the step to
   its mode.
7. **Who approves.** The authenticated owner of the installation. There are no roles or delegation.
8. **Budget.** The Work budget sums all its Tasks and correction Tasks. When exceeded, the next execution
   is denied and the Work becomes `needs_attention` (unchanged behaviour, new scope).

## Consequences

- `requirePlanApproval` and the plan-approval tool/state are replaced by the `plan` step and the approval
  event; the GitHub-token denial of ADR 0005 keys off the `publish` and `pr` modes.
- Trust is a Profile decision, so a cautious Profile and a bold one can coexist.
- The merge always needing a human is the one guarantee that does not depend on configuration.
- Adding a step later means adding a mode, not a flag.
