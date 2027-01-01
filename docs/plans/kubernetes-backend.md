# Plan: native Kubernetes backend and Helm chart

Historical record of how Kubernetes support was planned and built. The living
sources are the ADRs and the [Kubernetes guide](../manual/install-kubernetes.md); this page
keeps the plan itself (the original text is in Italian on the linked issues).

- Wayfinder map: [#3](https://github.com/petretiandrea/overlord/issues/3)
- Spec: [#25](https://github.com/petretiandrea/overlord/issues/25)
- Integration PR: [#43](https://github.com/petretiandrea/overlord/pull/43), merged
- Decisions: [ADR 0007–0014](../adr/)
- Shipped in: v1.0.0 (backend), v1.1.1 (chart published as an OCI artifact)

## Problem

Works only ran in Docker environments (Compose/DinD or Docker over SSH). A team with
a Kubernetes cluster had to keep a dedicated Docker host. The controller also
bypassed the `ExecutionBackend` port in several places (`=== "docker"` checks,
`instanceof DockerExecutionBackend`, a Compose-specific preflight), so a new backend
would have been one more special case. Parallel Codex Works invalidated each other's
ChatGPT login, which is the norm on Kubernetes.

## Solution

A `kubernetes` execution backend behind `ExecutionBackend`, with no change to the
domain model:

- one bare Pod per environment in the agents namespace, workspace on a per-Work PVC;
- installable with a Helm chart on any conformant cluster (Kubernetes ≥ 1.30) with
  Pod Security `restricted`, namespace-scoped RBAC, no RWX, no in-cluster image
  builds and no writable registry;
- the core decides from **backend capabilities**, never from the backend key
  (ADR 0007);
- environment images are prebuilt only: the agent image and toolchain variants
  (`-go`, `-python`, `-go-python`) published at each release, or a custom `base`;
- agents reach the controller through an internal Service on a separate execution
  port, with per-execution variables passed over exec stdin (ADR 0010);
- network: internet yes, cluster network no, when NetworkPolicies are active
  (ADR 0011);
- Codex Works are serialised by the **Codex login lease** on every backend
  (ADR 0009); Claude stays parallel through an OAuth token;
- the `ExecutionBackend` contract suite runs on Fake, Docker and Kubernetes (kind)
  in CI (ADR 0013).

Compose/DinD stays supported and unchanged.

## Test seams

1. The reusable `ExecutionBackend` contract suite, run against Fake, Docker and
   Kubernetes, plus a Kubernetes-only suite on kind through the same public interface.
2. The ADR 0007 core contracts (blueprint capability, `EnvironmentImages`,
   preflight/`ReadinessCheck`, `GET /backends`) proven with the Fake backend through
   the existing HTTP/lifecycle tests.
3. The Codex login lease proven through the scheduler.
4. The chart: `helm lint`, `kubeconform`, then `helm install` / `helm upgrade --atomic`
   on kind.

## Tickets

| # | Ticket |
|---|---|
| [#27](https://github.com/petretiandrea/overlord/issues/27) | Reusable `ExecutionBackend` contract suite, with exec cases |
| [#28](https://github.com/petretiandrea/overlord/issues/28) | Blueprint capability, workspace↔backend pairing, `GET /backends` |
| [#29](https://github.com/petretiandrea/overlord/issues/29) | `EnvironmentImages` port per backend key |
| [#30](https://github.com/petretiandrea/overlord/issues/30) | `validateDefinition` and backend preflight, `ReadinessCheck` in core |
| [#31](https://github.com/petretiandrea/overlord/issues/31) | Claude with OAuth token only |
| [#32](https://github.com/petretiandrea/overlord/issues/32) | Codex login lease |
| [#33](https://github.com/petretiandrea/overlord/issues/33) | Execution endpoint on a separate port |
| [#34](https://github.com/petretiandrea/overlord/issues/34) | Tracer bullet: Kubernetes backend with Pod and exec, contract suite on kind |
| [#35](https://github.com/petretiandrea/overlord/issues/35) | Workspace on PVC, Kubernetes backend wired into the controller |
| [#36](https://github.com/petretiandrea/overlord/issues/36) | Environment images on Kubernetes |
| [#37](https://github.com/petretiandrea/overlord/issues/37) | Resources, quotas and Pod failure classification |
| [#38](https://github.com/petretiandrea/overlord/issues/38) | Kubernetes backend readiness check |
| [#39](https://github.com/petretiandrea/overlord/issues/39) | Agent networking on Kubernetes |
| [#40](https://github.com/petretiandrea/overlord/issues/40) | Single release from a tag |
| [#41](https://github.com/petretiandrea/overlord/issues/41) | Complete Overlord Helm chart |
| [#42](https://github.com/petretiandrea/overlord/issues/42) | Kubernetes guide |

The full user stories (85 of them), implementation decisions and out-of-scope list
are in issue #25.

## Out of scope

Not verified in CI and listed as such in the guide's compatibility section: GKE
Autopilot, OpenShift, RWOP, other CNIs, multi-node clusters, proxy timeouts on long
execs.
