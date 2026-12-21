# 0013 Kubernetes backend contract suite on kind

## Context

The `ExecutionBackend` contract suite (§567 of the design) runs unchanged on Fake and Docker, but
receives a folder on the host as workspace: on Kubernetes the workspace is a PVC that the controller
never mounts (ADR 0008). The research on exec, networking and quotas only read the documentation:
real behavior (stdin/EOF v5, stream reattach, NetworkPolicy, Pod Security `restricted`, Pending,
dry-run) must be proven on a real cluster in CI, without a registry and without a cloud.

## Decision

1. **A single common suite**, moved into a reusable module: each backend supplies the test
   backend + workspace pair (a folder for Docker/Fake, a PVC created by the fixture for Kubernetes).
   The assertions stay identical.
2. **The common suite grows** with `exec` port cases valid everywhere: stdin with EOF, non-zero exit
   code, cancel that kills the whole process group (children included). They run on Fake, Docker and
   Kubernetes.
3. **Kubernetes-only suite** for the rest: NetworkPolicy (`isolated` without network; `egress` to
   the internet yes, private networks and `169.254.169.254` no, controller only on the execution
   port), Pod Security `restricted` enforced, PVC `WaitForFirstConsumer`, "never" (`policy_denied`
   with a small ResourceQuota), "now" (Unschedulable → retryable `infrastructure`, short test
   timeout), non-retryable OOMKilled, failed pull on a nonexistent tag, readiness check dry-run, no
   secret in argv or `/proc/*/cmdline`.
4. **Real permissions**: the backend runs from the runner with the token of a ServiceAccount that has
   only the agents' namespace-scoped Role, in the namespace labeled `enforce: restricted`. Namespace,
   Role and labels come from the same manifests the chart reuses. The controller is not in the
   cluster: the suite tests the backend, the Helm installation is tested separately.
5. **Stream reattach** proven with a TCP proxy in Node, inside the test, between the backend and the
   API server: the test cuts the connections during a long `exec` and verifies complete output, no
   duplicates, and the correct exit code.
6. **Cluster**: single-node kind, default kindnet CNI (enforces NetworkPolicies since kind v0.24);
   Calico only if a network case fails. Agent image built in the job and loaded with
   `kind load docker-image` (`imagePullPolicy: IfNotPresent`); public images with a normal pull.
7. **CI**: `kubernetes` job alongside `docker`, on every push and PR, `timeout-minutes: 30`, matrix
   on the minimum supported version (**Kubernetes 1.30**: exec WebSocket v5 by default, Pod Security
   admission GA) and on the latest available on kind.

## Consequences

- Kubernetes < 1.30 is not supported.
- Still unverified, and the Kubernetes guide says so in a "Compatibility" section (verified in CI /
  not verified): idle timeouts of load balancers and proxies in front of the API server on long
  execs, GKE Autopilot, OpenShift, RWOP, CNIs other than kindnet, multi-node.
- Constraint for OpenShift (SCC with random UID): images and manifests do not assume a fixed UID, no
  mandatory `runAsUser`.
- The Role used by the tests and the chart's Role cannot diverge: they come from the same source.
