# 0008 Kubernetes backend: one bare Pod per environment, exec without reattach

## Context

The Kubernetes backend must implement `ExecutionBackend` without changing the core. The alternatives
for an `EnvironmentInstance` were Pod, Job and StatefulSet. The research on exec (`setsid` + a file
per command, streaming with `tail`) left one question open: must the `exec` port, a single Promise,
become start/attach so that an execution can be reattached after a controller restart?

## Decision

1. **One bare Pod per environment**: `restartPolicy: Never`, deterministic name (hash of owner and
   `instanceId`) for an idempotent `create`, no ownerReference. Re-provisioning is decided by the
   core, never by a Kubernetes controller.
2. **Expiry** = `activeDeadlineSeconds` from `expiresAt`, plus the same `sleep` until expiry that
   Docker uses.
3. **Ownership**: labels `overlord.io/owner` and `overlord.io/instance` (hash) for selectors; the
   instance JSON lives in an annotation. Same ownership checks as the Docker backend.
4. **Pending inside `provision`**: it waits for the Pod to be Ready. Image or configuration errors
   fail immediately; `Unschedulable` waits up to a configurable timeout. `inspect` reports
   `ready`, `terminating`, `unhealthy` (Pending, Failed, Succeeded) or `terminated` (Pod absent).
5. **`exec` unchanged**. Stream reattach applies only within the same controller process. Cancel
   kills the process group; the Pod is destroyed only if the kill fails.

## Consequences

- After a controller restart the running execution fails ("outcome uncertain"), as with Docker.
  Release goes through the drain on `SIGTERM` (ADR 0014), not through reattach.
- The Work's Secret is created before the Pod and then receives an ownerReference to the Pod.
  `listManaged` lists the Pods and sweeps orphaned Secrets; Work PVCs never enter it.
- `blueprint.cache` becomes an `emptyDir` per environment: the cache is not shared between
  environments.
- `isolated` is accepted only with NetworkPolicies enabled in the chart; `--pids-limit` has no
  per-Pod equivalent.
