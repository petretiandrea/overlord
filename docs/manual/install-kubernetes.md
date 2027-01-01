# Overlord on Kubernetes

Guide to installing and managing Overlord with the Helm chart in `charts/overlord/`. It describes what the
chart and the backend do today; the decisions are in the ADRs
[0008](../adr/0008-backend-kubernetes-pod.md)–[0014](../adr/0014-chart-helm.md). For Docker Compose
see [Docker Compose](install-compose.md).

How it is built: the **controller** runs in a Deployment (one replica) in the release namespace; each
environment of a Work is a **Pod** in the agents namespace (`<release>-agents`), with a **PVC** for
the Work's workspace. The `kubernetes` backend is the only one registered by the chart seed; there is no DinD.

## Prerequisites

- **Kubernetes ≥ 1.30** (`kubeVersion: ">=1.30.0-0"` in the chart): WebSocket v5 exec and Pod Security
  admission.
- **StorageClass** with dynamic provisioning: one for the controller PVC and one for the Work
  workspaces. If you specify nothing, the cluster default is used. A StorageClass that does not exist makes
  `helm install` fail with a message listing the available ones (the check is skipped with
  `helm template`, where the cluster is not reachable).
- **A CNI that enforces NetworkPolicies**, only if you turn on `networkPolicy.enabled` (see
  [Network and isolation](#network-and-isolation)).
- `helm` 3 and `kubectl` on your computer.
- The controller and agent images, by default `ghcr.io/petretiandrea/overlord` and
  `ghcr.io/petretiandrea/overlord-agent`. A `vX.Y.Z` tag publishes them to GHCR
  (`.github/workflows/release.yml`); the **chart does not**: there is no OCI registry or Helm repo.

## Installation

From the checkout of the tag you want to install (the `stakater/application` subchart is already vendored in
`charts/overlord/charts/`, no `helm dependency build` needed):

```sh
git clone https://github.com/petretiandrea/overlord.git && cd overlord
git checkout vX.Y.Z

helm install overlord ./charts/overlord \
  --namespace overlord --create-namespace
```

The release workflow also publishes the chart as an OCI artifact, with the same version as the tag
(`helm registry login ghcr.io` if the package is private):

```sh
helm install overlord oci://ghcr.io/petretiandrea/charts/overlord --version X.Y.Z \
  --namespace overlord --create-namespace
```

The controller namespace may have the `restricted` Pod Security label: the controller Pods
are designed to comply with it (tested in CI). The chart does not set it on your namespace.
The agents namespace, on the other hand, is created by the chart with `pod-security.kubernetes.io/enforce:
restricted` and the annotation `helm.sh/resource-policy: keep` (it survives `helm uninstall`).

The NOTES printed by Helm explain how to reach the UI and how to read the API token:

```sh
kubectl -n overlord port-forward svc/overlord 3000:3000
kubectl -n overlord get secret overlord-secrets \
  -o jsonpath='{.data.OVERLORD_API_TOKEN}' | base64 -d
```

Open `http://127.0.0.1:3000/` and enter the token, then continue with [Getting started](getting-started.md).

### Main values

The default values and their comments are in `charts/overlord/values.yaml`. The ones you usually
change:

| Value                                                                                        | Default                                                         | Purpose                                                                                                                |
| -------------------------------------------------------------------------------------------- | --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `maxConcurrent`                                                                              | `2`                                                             | Parallel Works (1–32), see [Sizing](#sizing-maxconcurrent)                                                             |
| `agents.namespace.create` / `.name`                                                          | `true` / `<release>-agents`                                     | Creates the agents namespace or uses an existing one (the Pod Security labels are then yours)                          |
| `agents.resources.cpus` / `.memory`                                                          | `"2"` / `4Gi`                                                   | Resources of an agent Pod (requests = limits); `blueprint.cpus`/`memory` override them                                 |
| `agents.resources.tmpSizeLimit`, `.cacheSizeLimit`, `.logMargin`                             | `1Gi`, `4Gi`, `512Mi`                                           | Pod ephemeral storage: `/tmp` + `/cache` + log margin                                                                  |
| `agents.workspace.storageClass`                                                              | `""` (cluster default)                                          | StorageClass of the Work PVCs                                                                                          |
| `agents.workspace.size`                                                                      | `10Gi`                                                          | Size of each Work's PVC (the same for all)                                                                             |
| `agents.workspace.accessMode`                                                                | `ReadWriteOnce`                                                 | Also accepts `ReadWriteOncePod` (not verified, see [Compatibility](#compatibility))                                    |
| `agents.workspace.fsGroup`                                                                   | `1000`                                                          | Group owning the volume; empty lets the platform decide                                                                |
| `agents.readyTimeoutSeconds`                                                                 | `300`                                                           | How long a Pod can stay unschedulable during `provision`                                                               |
| `agents.imagePullSecrets`                                                                    | `[]`                                                            | Secrets (in the agents namespace) to pull the agent images                                                             |
| `agents.image.repository` / `.tag`                                                           | `ghcr.io/petretiandrea/overlord-agent` / `""`                   | Image of the seed environment; empty tag = chart `appVersion`                                                          |
| `agents.quota.enabled` and `.cpu`, `.memory`, `.pods`, `.persistentvolumeclaims`, `.storage` | `false`                                                         | Optional ResourceQuota of the agents namespace                                                                         |
| `controller.persistence.storageClass`, `.storageSize`, `.existingClaim`                      | `null`, `10Gi`, `""`                                            | Controller PVC (database and Work state); `existingClaim` must be accompanied by `name` with the same name             |
| `controller.deployment.image.repository` / `.tag` / `.pullPolicy`                            | `ghcr.io/petretiandrea/overlord`, chart version, `IfNotPresent` | Controller image                                                                                                       |
| `orchestration.network`                                                                      | `""` (= `egress`)                                               | Network of the seed environment: `egress` or `isolated` (requires `networkPolicy.enabled`, otherwise the render fails) |
| `orchestration.config`                                                                       | `{}`                                                            | Deep merge onto the `orchestration.json` seed (maps merged, lists and scalars replaced)                                |
| `executionPort`                                                                              | `8081`                                                          | Port of the execution listener, reached only by agents                                                                 |

`kubernetes.json` (the backend configuration: namespace, ServiceAccount, `pvc`, `resources`,
`readyTimeoutSeconds`, `networkPolicy.enabled`, `imagePullSecrets`) is a ConfigMap generated by the
chart from these values and re-read at every controller start. The controller rejects unknown keys
(typos): do not write it by hand, change the values.

The `orchestration.json` seed is copied **only once** into the data volume on first start and imported once into
the database (ADR 0023): afterwards the configuration is managed by the UI and changing `orchestration.*` or `maxConcurrent` in an upgrade no longer
modifies it. The seed registers a single environment (`codex-default`, backend `kubernetes`), an `empty`
workspace per Work and the workspace retention (archiving after 48 hours).

## Secrets

Without `secrets.existingSecret` the chart creates `<release>-secrets` with an `OVERLORD_API_TOKEN` generated
the first time and **kept** across upgrades and `helm uninstall` (it uses `lookup` and
`helm.sh/resource-policy: keep`).

With `helm template` or Argo CD, `lookup` is empty: the token would be regenerated on every render. In those
cases, and whenever you want to manage the Secret yourself, create one with the key `OVERLORD_API_TOKEN` (plus
any other controller environment variables: the Secret is read in full with `envFrom`):

```sh
kubectl -n overlord create secret generic overlord-api \
  --from-literal=OVERLORD_API_TOKEN="$(openssl rand -hex 32)"

helm install overlord ./charts/overlord --namespace overlord \
  --set secrets.existingSecret=overlord-api \
  --set global.secrets.existingSecret=overlord-api
```

**The name must be repeated twice**: a subchart does not read the parent's values, so
`global.secrets.existingSecret` is also needed. If the two values differ, the chart stops with a message.

### Claude

Claude Code uses only an **OAuth token** (no API key: `ANTHROPIC_API_KEY` is not supported).
On your computer run `claude setup-token` and paste the token in **Integrations → Claude Code**
(or in the Guided setup). Alternatively the controller uses `CLAUDE_CODE_OAUTH_TOKEN` if
present in its environment, for example as a key of the `existingSecret`; a token saved from the UI takes
precedence.

### Codex

Codex uses the ChatGPT login, which is done **from the UI** (Integrations → Codex, device-code
login). There is nothing to put in the values. The controller keeps its `auth.json` in the data
volume and gives a fresh copy to every execution, then picks up the renewed file
([ADR 0009](../adr/0009-login-codex-in-lease.md)). Consequences:

- **Only one Codex Work at a time** (lease fixed at 1, not configurable). The others stay queued
  with a visible reason, they do not fail. Claude and the other agents remain parallel.
- If the renewed token does not return to the controller (dead Pod, controller restart during
  the execution), the login shows as "login required" and the execution fails as `policy_denied`,
  with no retry: redo the login from the UI.

## Exposure

The controller Service has two ports: `http` (`3000`: UI, API, webhooks) and `execution`
(`executionPort`: agents only). **Never expose the second one.**

- **Ingress** (off by default): `controller.ingress.enabled`, `ingressClassName`, `hosts` (with
  `servicePort: http`), `annotations`, `tls`. It exposes only the `http` port.
- **cloudflared** (off by default): `cloudflared.enabled: true`. The tunnel token lives in an
  existing Secret with the key `token`; the name is in
  `cloudflared.deployment.env.TUNNEL_TOKEN.valueFrom.secretKeyRef.name` (default `cloudflared-token`).
  In the tunnel, point to `http://<release>.<namespace>.svc:3000`, never to the execution port.
- **Port-forward**: without an Ingress, `kubectl port-forward` as in the NOTES.

The controller NetworkPolicy (only with `networkPolicy.enabled`) leaves the `http` port open to everyone
and opens the execution port only to the agents namespace. If your Ingress controller has
different selectors, the `http` port is not affected.

## Network and isolation

With `networkPolicy.enabled: true` the chart creates in the agents namespace:

- `…-agents-deny-ingress`: nobody reaches an agent Pod over the network (exec goes through the API server and
  kubelet);
- `…-agents-isolated`: `isolated` environments have no network, neither DNS nor controller;
- `…-agents-egress`: `egress` environments reach the internet, DNS (`networkPolicy.dns`,
  default `kube-system` with `k8s-app: kube-dns`) and **only** the controller's execution port; they do not
  reach the ranges in `networkPolicy.excludedCidrs` (private, link-local, including the
  `169.254.169.254` metadata). Empty the list to allow them (for example a self-hosted Git on a private IP);
  `networkPolicy.extraEgress` adds raw rules.

> **Warning: apparent isolation only.** NetworkPolicies are accepted by any cluster but
> **applied only if the CNI enforces them**. With `networkPolicy.enabled: true` on a CNI that
> ignores them, the chart installs without errors and the `isolated` and `egress` environments are **not isolated**.
> Check your CNI before trusting it, for example by starting an `isolated` Work that attempts a
> connection.

With `networkPolicy.enabled: false` (default) `egress` is not filtered and the backend **rejects
`isolated` environments**: the definition validation fails with "The 'isolated' network requires the chart's
NetworkPolicies". An environment without `network` is treated as `isolated`, so it too is
rejected; the chart seed uses `egress` (or `orchestration.network`).

## Health, metrics and alerts

The liveness and startup probes use `/health`, which answers 503 after a minute without a successful scheduler tick:
a stuck engine gets its Pod restarted (after the drain, like any stop). Readiness uses `/health/live`, so the console
and `/metrics` stay reachable meanwhile. See [Health and metrics](api.md#health-and-metrics).

With the Prometheus Operator installed:

```yaml
monitoring:
  labels: { release: kube-prometheus-stack } # whatever your Prometheus selects on
  serviceMonitor:
    enabled: true
  prometheusRule:
    enabled: true
```

The alerts cover: controller not scraped, scheduler stuck or failing, reconciliation failing, a missing agent login,
undelivered external actions and a Work waiting for the owner for over an hour. Prometheus sends the API token unless
`monitoring.serviceMonitor.tokenKey` names a dedicated `OVERLORD_METRICS_TOKEN` in your Secret.

## Sizing `maxConcurrent`

Every running Work is a Pod with `agents.resources` as requests **and** limits (Guaranteed QoS). The one
exception is CPU when `agents.resources.cpuLimit` is set above `cpus`: the Pod is scheduled and counted
against the quota with `cpus`, and may burst up to `cpuLimit` while the node has idle CPU. That makes the Pod
Burstable, so it is evicted before Guaranteed Pods under node memory pressure; memory stays equal.
The controller does not read the Nodes and does not know the capacity: `maxConcurrent` is global and fixed.
Choose `maxConcurrent × requests` below what the cluster can schedule (and below `agents.quota`, if
on). The Helm NOTES print the CPU total.

If it does not fit, the Pod stays `Pending` up to `agents.readyTimeoutSeconds` and then the Work fails with
a retryable error (retried with the engine's backoff); the same for `exceeded quota`. If instead the
requests of an environment exceed the ResourceQuota `hard`, the Work fails immediately and is not
retried. A Pod killed by OOM is not retried: raise `blueprint.memory`. Remember that Codex Works are
serialized by the lease anyway.

## Upgrade with drain

```sh
helm upgrade overlord ./charts/overlord --namespace overlord \
  --atomic --timeout 40m
```

The drain happens on `SIGTERM`, so it applies to every way the controller Pod stops: upgrade, Pod deletion, node
drain. The controller starts no new execution and waits for the running ones, up to `upgrade.drainTimeout`
(default `30m`). Meanwhile it keeps answering: agents reach their tools, and webhooks and console requests are
saved; the next Pod runs them. Past the timeout the executions still running are **interrupted** and the Pod is
replaced anyway.

- `controller.deployment.terminationGracePeriodSeconds` (default `1920`) must be at least 60s longer than
  `upgrade.drainTimeout`; raise both together (the chart checks).
- With `--wait` or `--atomic`, Helm's `--timeout` (default 5 minutes) **must be greater** than
  `upgrade.drainTimeout`.
- The controller logs how many jobs were still running if it had to stop with some.
- Requests reach a terminating Pod through the Service because kube-proxy falls back to serving, terminating
  endpoints when none is ready. An Ingress controller or CNI that does not do this returns errors for the length of
  the drain.
- Upgrading **from a release with the drain Job**: the old Pod does not wait on `SIGTERM` beyond about 100 seconds,
  and the new chart has no Job. Upgrade while no Work is running, or call `POST /engine/drain` first and wait for
  `active` to be 0 in `GET /engine/status`.

The controller Pod carries `OVERLORD_RELEASE_REVISION`, so every `helm upgrade` replaces it and
re-reads the ConfigMaps. The strategy is `Recreate`, and the chart refuses a second controller (more than one
replica, autoscaling, rolling updates): see [ADR 0029](../adr/0029-controller-singolo.md). A deleted or evicted Pod
is replaced while it is still draining; the new one waits for the lock on the data directory
(`controller.lock`) and so may restart a few times before it takes over.

`helm uninstall` leaves the controller PVC, the generated Secret and the agents namespace
(`helm.sh/resource-policy: keep`).

### Uninstalling and reinstalling

- **Same release name, same namespace** (tested in CI): `helm install` re-adopts on its own the
  agents namespace, the Secret (same API token) and the PVC (same data).
- **Same release name, different controller namespace**: Helm refuses with `invalid ownership
metadata` on the Namespace `<release>-agents`, which is cluster-scoped and remembers the namespace of the release
  that created it. Move the annotation and reinstall (tested in CI):

  ```sh
  kubectl annotate namespace <release>-agents meta.helm.sh/release-namespace=<new-namespace> --overwrite
  helm install <release> ./charts/overlord --namespace <new-namespace>
  ```

  The Secret and the PVC live in the controller namespace: new ones are created in the new namespace
  (new token, empty data). To keep the old ones, recreate them in the new namespace before the install.

- **Complete removal**: after `helm uninstall` delete by hand what remains (the PVCs of archived
  Works are in the agents namespace and go away with it):

  ```sh
  kubectl delete namespace <release>-agents
  kubectl -n <namespace> delete secret <release>-secrets pvc <release>-data
  ```

## Cleaning up archived PVCs

Every Work has a PVC. With `workspaceRetention.enabled` (console: Settings → Workspaces) a closed Work's workspace is
archived after `archiveAfterMs` (the PVC is labeled `overlord.io/archived=true`) and **deleted after
`releaseAfterMs`** (default 7 days after the Work closed; ADR 0025). The controller can delete a PVC but not list them,
and only deletes one that is archived. Until retention is on, or for a PVC that was archived by hand, the PVC counts
towards the `agents.quota.persistentvolumeclaims` and `agents.quota.storage` quotas and can be removed by hand:

```sh
kubectl -n overlord-agents get pvc -l overlord.io/archived=true
kubectl -n overlord-agents delete pvc -l overlord.io/archived=true
```

(`overlord-agents` is `<release>-agents` or `agents.namespace.name`.) Deleting permanently removes the files of those
Works.

## Compatibility

### Verified in CI

The `kubernetes` job in `.github/workflows/ci.yml` runs on every push and PR on **single-node kind, kindnet
CNI**, with **Kubernetes 1.30** (`kindest/node:v1.30.13`) and with the **latest** version kind
offers:

- backend contract suite with the chart's Role and manifests: idempotent provision, Pod Security
  `restricted`, permission preflight, dry-run, no secrets in argv or in `/proc/*/cmdline`,
  exec reattachment after the API server connection is interrupted (test TCP proxy),
  PVC that survives a new Pod and is writable by the non-root user, ResourceQuota (`policy_denied`),
  unschedulable Pod, OOM, pull of a nonexistent tag;
- `helm install` of the chart (controller under `restricted` Pod Security, with `networkPolicy.enabled`),
  `/health` response, `helm upgrade --atomic` with the drain Job and API token preservation,
  clear error on a nonexistent StorageClass;
- `helm lint` and `kubeconform` on the default values and with everything on.

### Not verified

There are no CI tests for:

- **GKE Autopilot**, **OpenShift** (the chart does not assume a fixed UID for agents, but the controller
  sets `runAsUser: 1000`; it has not been tried with SCCs);
- **`ReadWriteOncePod`** (accepted by `agents.workspace.accessMode`, never tried);
- **CNIs other than kindnet** (Calico, Cilium, …) and therefore the actual enforcement of
  NetworkPolicies outside kindnet. Even on kindnet the network tests
  (`test/kubernetes-network-kind.test.ts`: `isolated`, `egress`, controller only on the execution
  port) **do not run in CI**: they need `OVERLORD_K8S_NETWORK=1`, which the workflow does not set;
  the chart is tested with the policies active only for installation;
- **multi-node clusters**;
- **idle timeouts of proxies and load balancers** in front of the API server on long `exec`s: the backend
  reattaches the interrupted stream (tested with a test proxy), but it is not tested with a real
  load balancer.

### Known limitations

- **No CI test of a complete Work on a cluster** with the chart: CI tests the backend, the
  installed chart and the upgrade, but not a Work from start to finish (controller in the cluster that
  starts an agent Pod and runs Codex or Claude).
- **`initialize` and `maxAgeHours` are rejected** in Kubernetes environment definitions: the
  backend neither builds nor rebuilds images. Put the steps in your own image specified in
  `blueprint.base` and update the tag. For the toolchain (Go, Python) the controller uses the published
  variants of the agent image (`-go`, `-python`, `-go-python`) when the environment uses
  the chart's agent image.
- **Environments on the agent image follow the controller.** Whatever tag of
  `overlord-agent` an environment was saved with (the seed writes the version of its first
  start), its Pods run the agent image of the running release, keeping any `-go`/`-python`
  variant. To stay on a version of your own, publish the image under another repository.
- **No image builds** by the chart or the backend. The chart is installed from the checkout
  or from the OCI package on GHCR (not tested in CI: it requires a real tag).
- The environment's `configuration` has no options on Kubernetes: any key is rejected.
- No automatic cleanup of archived PVCs (see above); size and StorageClass of the Work PVCs
  are only in the values, the same for every Work.
