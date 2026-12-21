# Decisioni architetturali (ADR)

Una pagina breve per decisione: contesto, scelta, conseguenze. Nuove decisioni: nuovo file numerato.

- [0001 Motore unico ed esagonale](0001-motore-unico.md)
- [0002 Consegna esterna: outbox, idempotenza, riconciliazione](0002-outbox-e-riconciliazione.md)
- [0003 Runtime agente come porta](0003-runtime-agente.md)
- [0004 Segreti mai nei prompt né in argv](0004-segreti.md)
- [0005 Controlli di pubblicazione: verifica e approvazione](0005-controlli-pubblicazione.md)
- [0006 Provider: un contratto, nessun cablaggio nel core](0006-provider.md)
- [0007 Backend di esecuzione: capability, non nomi](0007-contratti-backend.md)
- [0008 Backend Kubernetes: un Pod nudo per ambiente, exec senza riaggancio](0008-backend-kubernetes-pod.md)
- [0009 Login Codex in lease: una sola esecuzione Codex alla volta](0009-login-codex-in-lease.md)
- [0010 Endpoint d'esecuzione su Kubernetes](0010-endpoint-esecuzione-kubernetes.md)
- [0011 Rete degli agenti su Kubernetes: internet sì, rete del cluster no](0011-rete-agenti-kubernetes.md)
- [0012 Risorse e quote dei Work su Kubernetes: Guaranteed, "mai" contro "ora"](0012-risorse-quote-kubernetes.md)
- [0013 Contract suite del backend Kubernetes su kind](0013-contract-suite-kubernetes-kind.md)
- [0014 Chart Helm di Overlord: wrapper su `stakater/application`, rilascio unico, push OCI su GHCR](0014-chart-helm.md)
