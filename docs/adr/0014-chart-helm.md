# 0014 Overlord Helm chart: wrapper over `stakater/application`, single release, OCI push to GHCR

## Context

The decisions of the Kubernetes map (ADR 0008, 0010–0013) call for a chart that installs the
controller and prepares the agents namespace on any conformant cluster (≥ 1.30), with Pod Security
`restricted`, namespace-scoped RBAC, optional NetworkPolicies and a release with drain. Today there
are no release tags or images published by CI. Hand-writing Deployment, Service, Ingress, PVC, probes
and securityContext duplicates what a generic chart already offers; but a generic chart creates
resources in a single namespace and does not know Overlord's version.

## Decision

1. **Location**: `charts/overlord/` at the root; `deploy/` stays Compose's.
2. **Parent chart `stakater/application`** (`~9.3`) as a dependency, with `Chart.lock` and the `.tgz`
   **committed** in `charts/overlord/charts/`: `helm install ./charts/overlord` works from the
   checkout without `helm dependency build`. Updating it is an explicit `helm dependency update`.
   - Alias **`controller`**: Deployment (1 replica, `Recreate`, probe on `/health`, `preStop` with
     drain, `terminationGracePeriodSeconds` 120), one Service, Ingress (off by default, `http` port
     only), controller PVC with `keep` or `existingClaim`, ServiceAccount, seed ConfigMap, and the
     `pre-upgrade` drain Job (`job.jobs.drain`, hook annotations on the Job).
   - Alias **`cloudflared`**: second use of the same chart, `condition: cloudflared.enabled` (off),
     token from `existingSecret`, pinned image tag.
   - **Our own templates**: the whole agents namespace (Namespace with `restricted` PSS labels and
     `keep`, Role, RoleBinding to the controller's ServiceAccount, agents ServiceAccount without
     token, NetworkPolicy, optional ResourceQuota), the controller's NetworkPolicy, the
     `kubernetes.json` ConfigMap, the API token Secret generated with `lookup`, the `fail` on a
     nonexistent StorageClass (skipped when `lookup` is empty).
3. **One Service, two ports** (`http`, `execution`): `OVERLORD_EXECUTION_TOOLS_URL` =
   `http://<release>.<namespace>.svc:<executionPort>`. Corrects point 1 of ADR 0010.
4. **Namespace**: controller in the release namespace (PSS label documented, not imposed); agents
   namespace created by the chart (`<release>-agents`) or pre-existing with
   `agents.namespace.create: false` (labels are the installer's responsibility).
5. **Backend configuration** in `kubernetes.json` (ConfigMap in `/etc/overlord/`, re-read at every
   start, `checksum/config` on the Pod), not in the seed. The default seed registers only the
   `kubernetes` backend; no DinD.
6. **Values**: `application`'s structure under `controller:`/`cloudflared:` with the `restricted`
   defaults already set (no `runAsUser`); our own keys at the top level: `agents.*`,
   `networkPolicy.*` (`enabled`, `excludedCidrs`, `extraEgress`, `dns`), `upgrade.drainTimeout`
   (30m), `secrets.existingSecret`, `orchestration.*`, `executionPort`, `maxConcurrent`.
7. **Secrets**: without `existingSecret` the chart creates `<release>-secrets` with a generated
   `OVERLORD_API_TOKEN`, preserved via `lookup` + `keep`; with Argo CD/`helm template`,
   `existingSecret` must be used.
8. **Single release**: a `vX.Y.Z` tag publishes the controller image, the agent image and the
   variants to GHCR. Chart `version` = `appVersion` = Overlord's version. Since the subchart does not
   see `appVersion`, `deploy/bump-version.mjs` updates `package.json`, `Chart.yaml` and the tags in
   `values.yaml` together; the `lint` job fails if they diverge. `agents.image.tag: ""` = `appVersion`.
9. **Chart push as an OCI artifact** (revised after the first release): the `chart` job of the
   release workflow runs `helm package` and `helm push` to `oci://ghcr.io/<owner>/charts/overlord`,
   with the same version as the tag and without overwriting an already published version. Installing
   from a checkout of the tag remains possible.
10. **Upgrade**: `helm upgrade --atomic --timeout` greater than `upgrade.drainTimeout` (Helm's
    default, 5m, would abandon the drain); the Job calls `/engine/resume` and fails if it times out.
11. **Compatibility**: `kubeVersion: ">=1.30.0-0"`; `startupProbe` with a 2-minute margin.
12. **CI**: `helm lint` and `kubeconform` (default values and "everything on") in the `lint` job; in
    the `kubernetes` job the contract suite fixture applies `helm template --show-only` of the agent
    templates (ADR 0013), then `helm install` on kind with the images loaded, `/health` and
    `helm upgrade --atomic` to exercise the drain hook.

## Consequences

- The chart follows the choices and limits of `stakater/application` (a single Deployment and
  Service per alias); whatever does not fit lives in our own templates.
- A chart-only change still requires an Overlord patch release.
- `helm install` can use `oci://ghcr.io/<owner>/charts/overlord --version X.Y.Z` without a checkout;
  the first time, the GHCR package must be made public by hand if installing without login is needed.
- The vendored `.tgz` is a binary in the repo, updated only on purpose.

> Note (implementation, ticket #41): a subchart does not read the parent's values (nor the parent's
> `.Release`, nor a checksum of what the parent renders). Therefore: (1) the Service with the `http`
> and `execution` ports and the drain Job are our own templates, not stakater's `service`/`job.jobs`,
> because they depend on `executionPort` and `upgrade.drainTimeout`; (2) the environment that depends
> on several values (`OVERLORD_EXECUTION_PORT`, `OVERLORD_EXECUTION_TOOLS_URL`) lives in the
> `<release>-env` ConfigMap, read via `envFrom`; (3) instead of `checksum/config` the Pod carries
> `OVERLORD_RELEASE_REVISION`: every `helm upgrade` replaces the Pod and re-reads the ConfigMaps;
> (4) `secrets.existingSecret` must be repeated as `global.secrets.existingSecret` (the chart rejects
> the two differing values); (5) `kubernetes.json` is mounted with `subPath` on `/overlord/data/`
> because the controller reads it from the data dir; (6) Overlord tags are in double quotes, third
> parties' (`cloudflared`) in single quotes, so `bump-version.mjs` ignores them.

> Note (SBR-228): the `pre-upgrade` drain Job and the `preStop` hook (points 2 and 10) are gone. The controller
> drains on `SIGTERM`: it starts no new execution, keeps serving, and waits up to `upgrade.drainTimeout` within
> `terminationGracePeriodSeconds`. An upgrade is no longer refused when Works outlast the timeout: they are
> interrupted.
