# 0012 Work resources and quotas on Kubernetes: Guaranteed, "never" versus "now"

## Context

On Docker, `blueprint.cpus`/`memory` are hard limits (`--cpus`, `--memory`, default 2 / 4g) and a
container either starts immediately or does not start. On Kubernetes a Pod can stay `Pending` for
lack of resources, be evicted under node pressure or killed for OOM, and the agents namespace may
have a ResourceQuota. The controller has RBAC only on the agents namespace: it does not read Nodes,
so it does not know whether a Pod would fit on any node. The domain (`WorkspaceDefinition`, rules)
is not touched.

## Decision

1. **QoS Guaranteed**: `blueprint.cpus`/`memory` → `limits`, with `requests` = `limits`. Defaults in
   the chart values (`agents.resources`, 2 CPU / 4Gi as Docker); the blueprint overrides them. No
   Burstable and no requests/limits ratio.
2. **Declared ephemeral storage**: `requests` = `limits.ephemeral-storage` = sum of the `sizeLimit`s
   of `/tmp` and `/cache` plus a margin for logs (values). Filling the disk leads to eviction of the
   Pod, not to node degradation.
3. **Optional ResourceQuota** from the chart (`agents.quota.enabled: false` by default) on
   `requests.cpu`, `requests.memory`, `pods`, `persistentvolumeclaims`, `requests.storage`. No
   `LimitRange`: every Pod already declares its resources. The controller's Role adds
   `resourcequotas` get/list.
4. **"Will never fit" versus "does not fit now"**:
   - *never*: the environment's `requests` > the ResourceQuota's `hard`. The per-environment
     readiness check reports `problem`; `provision` fails as `policy_denied`, no retry.
   - *now*: `exceeded quota` on `create`, or `Unschedulable` beyond the timeout (5 min, ADR 0008) →
     `infrastructure` with `safeToRetry: true`, core backoff up to `maxAttempts`.
   - A Pod too large for any node is indistinguishable from "cluster full right now": it is treated
     as *now*, and the scheduler's message goes into the error.
5. **Failures during an execution** (Pod `unhealthy`, ADR 0008):
   - `Evicted` (node pressure, preemption) → `infrastructure`, retryable;
   - `OOMKilled` → `infrastructure` **not** retryable, message "raise `blueprint.memory`";
   - `DeadlineExceeded` → same as expiry on Docker.
6. **Pending consumes useful life**: `activeDeadlineSeconds` = `expiresAt - now` at `create`; the Pod
   never lives beyond `expiresAt`. The core does not change.
7. **Workspace PVC**: size and StorageClass only from the values (default 10Gi), no override per
   `WorkspaceDefinition`; growing = manual expansion (`allowVolumeExpansion`).
8. ~~**No automatic cleanup of archived PVCs**~~ (replaced by [0025](0025-rilascio-del-workspace.md)), as today for folders: `kubectl delete pvc -l overlord.io/archived=true`
   is documented. Archived ones count toward the PVC quota.
9. **Parallelism**: `maxConcurrent` stays global (chart values); no scheduler aware of cluster
   capacity. A full cluster produces retryable errors (point 4); the NOTES suggest capacity ÷
   resources per Work.

## Consequences

- On a small node few Works fit (each Work reserves 2 CPU / 4Gi), but there are no memory evictions
  or unpredictable throttling.
- A blueprint too large for every node is discovered only after the retries, by reading the
  scheduler's message, not in advance.
- Without retention, archived PVCs accumulate: cleanup is manual.
