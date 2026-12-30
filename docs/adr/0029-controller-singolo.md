# 0029 A single controller: coordination is held in memory

Status: accepted.

## Context

Overlord is a personal factory with one controller. Several pieces of coordination live in that process or on its
disk, so a second controller next to it would not be a spare: it would break guarantees. Nothing recorded this.

## Decision

**Exactly one controller runs at a time for a data directory.** Stopping it (zero replicas) is fine; overlapping two,
even for the length of a rolling update, is not supported. The Helm chart refuses to render more than one replica,
autoscaling of the controller, or a strategy other than `Recreate`. Compose and `helm template` output edited by hand
are not checked.

## What a second controller would break

State as of release 1.50.1.

| State | Where | With two controllers | What it would take |
| --- | --- | --- | --- |
| Databases (`execution.db`, `state.db`) | SQLite files on the controller's volume | No shared database across nodes | A database server, and one migrator at startup (ADR 0026) |
| Agent login lease (ADR 0009) | `AgentLoginLease.holders`; not rebuilt at startup | Two Codex executions rotate the same refresh token and lose the login | A lease row with an expiry, taken in the claim transaction |
| Git integration of Task branches (ADR 0018) | `ExecutionScheduler.integrations` | Two Tasks of a Work merge into its branch at once | A per-Work lease held around the merge |
| Finalization of closed Works | `ExecutionScheduler.finalizing` | The same Work is finalized twice | A claim on the Work |
| Linear webhook inbox | `LinearAdapter.processing`; rows are read without a claim | Both ingest the same delivery | Claim rows with a lease |
| Linear token refresh | `LinearAdapter.refreshing` | Concurrent refreshes of one refresh token | A lease around the refresh |
| Execution tool tokens | `tokens` in `repository-tools.ts` | An agent's call reaching the other controller is refused | Durable or signed grants, or routing to the issuer |
| Console sessions and OAuth `state` | `oidc.ts`, `LinearAdapter.states` | A sign-in or an authorization fails on the other controller | Shared storage, or signed cookies |
| Agent logins | Files in the data directory; the device-code job in `runtime-http.ts` | Each has its own login; job status is visible on one only | Shared secret storage; one owner of the login flow |
| Settings, engine drain | Cached in the process | A saved change or `/engine/drain` reaches one only | Read or notify through the database; drain as stored state |
| Timers: scheduler tick, environment reconciliation, reminders, tracker status, schedules | `setInterval` in each process | Duplicated work, safe only where a step below protects it | Leader election, or a claim for every step |

Already safe, because it is decided in the database: execution and outbox claims with their leases, the
`maxConcurrent` count, the environment operation lease, one Work per schedule and minute.

**Notices are deduplicated durably, not in memory.** The plan, question and status messages of `WorkStatusSync` carry a
key that the Linear publisher records in `state.db`; its in-memory sets only avoid repeated attempts. Plan reminders
keep their state in `execution.db`. A second controller sharing those files would not repeat them.

Not coordination, so not a constraint: caches that can be rebuilt (GitHub installation tokens, image builds) and
what only the console displays (last webhook delivery, last scheduled start).

## Consequences

- No high availability: while the controller restarts, the console and the webhooks are unavailable. An upgrade
  drains running Works first (ADR 0014).
- A Pod deleted or evicted is replaced while it is still draining. The controller takes an exclusive lock on
  `controller.lock` in the data directory before opening anything, so the replacement waits. This is a guard for the
  handover, not support for two controllers.
- Capacity grows with agent Pods and `maxConcurrent`, not with controllers.
- New coordination state belongs in the database. If it has to stay in memory, add it to the table above.
- Controllers with separate data directories are separate installations. They must not share an agents namespace with
  the same owner identity (each destroys the compute it does not know) or a Codex login (ADR 0009).
- Running several controllers needs a new ADR, and every row above solved first.
