# Architecture Decision Records (ADR)

One short page per decision: context, decision, consequences. New decisions: a new numbered file.

- [0001 Single hexagonal engine](0001-motore-unico.md)
- [0002 External delivery: outbox, idempotency, reconciliation](0002-outbox-e-riconciliazione.md)
- [0003 Agent runtime as a port](0003-runtime-agente.md)
- [0004 Secrets never in prompts or argv](0004-segreti.md)
- [0005 Publication controls: verification and approval](0005-controlli-pubblicazione.md)
- [0006 Providers: one contract, no wiring in the core](0006-provider.md)
- [0007 Execution backends: capabilities, not names](0007-contratti-backend.md)
- [0008 Kubernetes backend: one bare Pod per environment, exec without reattach](0008-backend-kubernetes-pod.md)
- [0009 Codex login lease: one Codex execution at a time](0009-login-codex-in-lease.md)
- [0010 Execution endpoint on Kubernetes](0010-endpoint-esecuzione-kubernetes.md)
- [0011 Agent networking on Kubernetes: internet yes, cluster network no](0011-rete-agenti-kubernetes.md)
- [0012 Work resources and quotas on Kubernetes: Guaranteed, "never" versus "now"](0012-risorse-quote-kubernetes.md)
- [0013 Kubernetes backend contract suite on kind](0013-contract-suite-kubernetes-kind.md)
- [0014 Overlord Helm chart: wrapper over `stakater/application`, single release, OCI push to GHCR](0014-chart-helm.md)
- [0015 Work, Task and executions: Tasks under the Work, parallel and isolated](0015-work-task-esecuzioni.md)
