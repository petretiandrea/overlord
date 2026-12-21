# 0014 Chart Helm di Overlord: wrapper su `stakater/application`, rilascio unico, push OCI su GHCR

## Contesto

Le decisioni della mappa Kubernetes (ADR 0008, 0010–0013) chiedono un chart che installi il
controller e prepari il namespace agenti su qualunque cluster conforme (≥ 1.30), con Pod Security
`restricted`, RBAC namespace-scoped, NetworkPolicy opzionali e un rilascio con drain. Oggi non ci
sono tag di rilascio né immagini pubblicate dalla CI. Scrivere a mano Deployment, Service, Ingress,
PVC, probe e securityContext duplica ciò che un chart generico già offre; ma un chart generico crea
risorse in un solo namespace e non conosce la versione di Overlord.

## Decisione

1. **Posizione**: `charts/overlord/` alla radice; `deploy/` resta di Compose.
2. **Chart padre `stakater/application`** (`~9.3`) come dipendenza, con `Chart.lock` e il `.tgz`
   **committati** in `charts/overlord/charts/`: `helm install ./charts/overlord` funziona dal
   checkout senza `helm dependency build`. Aggiornarlo è un `helm dependency update` esplicito.
   - Alias **`controller`**: Deployment (1 replica, `Recreate`, probe su `/health`, `preStop` con
     drain, `terminationGracePeriodSeconds` 120), un Service, Ingress (spento di default, solo porta
     `http`), PVC del controller con `keep` o `existingClaim`, ServiceAccount, ConfigMap del seed, e
     il Job di drain `pre-upgrade` (`job.jobs.drain`, annotazioni hook sul Job).
   - Alias **`cloudflared`**: secondo uso dello stesso chart, `condition: cloudflared.enabled`
     (spento), token da `existingSecret`, tag immagine fisso.
   - **Template nostri**: tutto il namespace agenti (Namespace con etichette PSS `restricted` e
     `keep`, Role, RoleBinding verso il ServiceAccount del controller, ServiceAccount degli agenti
     senza token, NetworkPolicy, ResourceQuota opzionale), la NetworkPolicy del controller, la
     ConfigMap `kubernetes.json`, il Secret del token API generato con `lookup`, il `fail` su
     StorageClass inesistente (saltato quando `lookup` è vuoto).
3. **Un Service, due porte** (`http`, `execution`): `OVERLORD_EXECUTION_TOOLS_URL` =
   `http://<release>.<namespace>.svc:<executionPort>`. Corregge il punto 1 dell'ADR 0010.
4. **Namespace**: controller nel namespace della release (etichetta PSS documentata, non imposta);
   namespace agenti creato dal chart (`<release>-agents`) o preesistente con
   `agents.namespace.create: false` (etichette a carico di chi installa).
5. **Configurazione del backend** in `kubernetes.json` (ConfigMap in `/etc/overlord/`, riletta a ogni
   avvio, `checksum/config` sul Pod), non nel seed. Il seed di default registra solo il backend
   `kubernetes`; nessun DinD.
6. **Values**: struttura di `application` sotto `controller:`/`cloudflared:` con i default
   `restricted` già impostati (nessun `runAsUser`); chiavi nostre al primo livello: `agents.*`,
   `networkPolicy.*` (`enabled`, `excludedCidrs`, `extraEgress`, `dns`), `upgrade.drainTimeout`
   (30m), `secrets.existingSecret`, `orchestration.*`, `executionPort`, `maxConcurrent`.
7. **Segreti**: senza `existingSecret` il chart crea `<release>-secrets` con `OVERLORD_API_TOKEN`
   generato e conservato via `lookup` + `keep`; con Argo CD/`helm template` va usato `existingSecret`.
8. **Rilascio unico**: un tag `vX.Y.Z` pubblica su GHCR immagine del controller, immagine agente e
   varianti. Chart `version` = `appVersion` = versione di Overlord. Poiché il subchart non vede
   `appVersion`, `deploy/bump-version.mjs` aggiorna insieme `package.json`, `Chart.yaml` e i tag in
   `values.yaml`; il job `lint` fallisce se divergono. `agents.image.tag: ""` = `appVersion`.
9. **Push del chart come artefatto OCI** (rivista dopo la prima release): il job `chart` del
   workflow di rilascio fa `helm package` e `helm push` su
   `oci://ghcr.io/<owner>/charts/overlord`, con la stessa versione del tag e senza sovrascrivere
   una versione già pubblicata. Resta possibile installare da un checkout del tag.
10. **Upgrade**: `helm upgrade --atomic --timeout` maggiore di `upgrade.drainTimeout` (il default di
    Helm, 5m, abbandonerebbe il drain); il Job chiama `/engine/resume` e fallisce se scade.
11. **Compatibilità**: `kubeVersion: ">=1.30.0-0"`; `startupProbe` con margine di 2 minuti.
12. **CI**: `helm lint` e `kubeconform` (values di default e "tutto acceso") nel job `lint`; nel job
    `kubernetes` la fixture della contract suite applica `helm template --show-only` dei template
    agenti (ADR 0013), poi `helm install` su kind con le immagini caricate, `/health` e
    `helm upgrade --atomic` per esercitare l'hook di drain.

## Conseguenze

- Il chart segue le scelte e i limiti di `stakater/application` (un solo Deployment e Service per
  alias); ciò che non entra vive nei template nostri.
- Una modifica solo al chart richiede comunque una patch di Overlord.
- `helm install` può usare `oci://ghcr.io/<owner>/charts/overlord --version X.Y.Z` senza checkout;
  la prima volta il pacchetto GHCR va reso pubblico a mano se serve installare senza login.
- Il `.tgz` vendorizzato è un binario nel repo, aggiornato solo di proposito.

> Nota (implementazione, ticket #41): un subchart non legge i values del padre (né `.Release`
> del padre, né un checksum di ciò che il padre renderizza). Quindi: (1) il Service con le porte
> `http` ed `execution` e il Job di drain sono template nostri, non `service`/`job.jobs` di
> stakater, perché dipendono da `executionPort` e `upgrade.drainTimeout`; (2) l'ambiente
> dipendente da più values (`OVERLORD_EXECUTION_PORT`, `OVERLORD_EXECUTION_TOOLS_URL`) sta nella
> ConfigMap `<release>-env`, letta con `envFrom`; (3) al posto di `checksum/config` il Pod porta
> `OVERLORD_RELEASE_REVISION`: ogni `helm upgrade` sostituisce il Pod e rilegge le ConfigMap;
> (4) `secrets.existingSecret` va ripetuto come `global.secrets.existingSecret` (il chart rifiuta i
> due valori diversi); (5) `kubernetes.json` è montato con `subPath` su `/overlord/data/` perché il
> controller lo legge dalla data dir; (6) i tag Overlord sono tra doppi apici, quelli di terzi
> (`cloudflared`) tra apici singoli, così `bump-version.mjs` li ignora.
