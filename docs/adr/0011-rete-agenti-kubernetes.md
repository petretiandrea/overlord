# 0011 Agent networking on Kubernetes: internet yes, cluster network no

## Context

An `EnvironmentDefinition` declares `network: isolated | egress`. In Docker, `isolated` is
`--network none` (which also cuts off the execution endpoint), `egress` is `bridge` with no filters.
The Claude and Codex runtimes declare `requiresNetwork`, so they run only in `egress`. On Kubernetes
the only portable filter is the standard NetworkPolicy: it filters by IP/CIDR and port, not by
domain name (FQDN allowlists require Cilium or Calico extensions). A NetworkPolicy object is accepted
even if the CNI does not enforce it.

## Decision

1. **`isolated` = no network**, as in Docker: deny-all for ingress and egress, no DNS and no
   controller. A possible "controller only" mode will be a third value, not a redefinition.
2. **`egress` = all of the internet**: no allowlist, so as not to hinder agents (Git, model APIs,
   npm/pip/Go, any other site). Only the internal network is excluded: `ipBlock 0.0.0.0/0`
   (and `::/0`) with `except` on private and link-local ranges (`10.0.0.0/8`, `172.16.0.0/12`,
   `192.168.0.0/16`, `100.64.0.0/10`, `169.254.0.0/16`, `fc00::/7`, `fe80::/10`). The list is in the
   values and can be emptied (e.g. self-hosted Git on a private IP).
3. **Explicit exceptions for `egress`**: the controller Pod on `OVERLORD_EXECUTION_PORT` only
   (ADR 0010) and DNS (UDP/TCP 53) to the cluster resolver, chosen by a configurable selector
   (default namespace `kube-system`, label `k8s-app: kube-dns`).
4. **Ingress denied** across the whole agents namespace: exec goes through the API server and
   kubelet, nobody needs to reach an agent Pod over the network.
5. **Controller side**: an ingress policy opens the execution port to the agents namespace only; the
   main port (UI, API, webhook) stays open, because the Ingress controller's namespace varies.
6. **Enforcement declared, not detected**: `networkPolicy.enabled` in the values, default `false`.
   With `false` the chart creates no policies, `egress` stays open without filters as in Docker and
   `isolated` is rejected (ADR 0008). The chart notes ask for a CNI that enforces policies.
7. The backend labels each Pod with its network mode; the chart's policies select by label, the
   backend does not create NetworkPolicies.

## Consequences

- An agent does not reach other cluster services, the controller's main port or the cloud metadata
  endpoint (node credentials), but has full internet: exfiltration to the internet remains possible,
  as in Docker.
- With `networkPolicy.enabled: true` on a CNI that ignores policies, isolation is only apparent:
  responsibility lies with whoever installs.
- The contract suite on kind verifies that the generated policies really block: `isolated` without
  DNS, `egress` without the internal network or the main port, execution port reachable.
