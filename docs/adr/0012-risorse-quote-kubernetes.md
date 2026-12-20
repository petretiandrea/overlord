# 0012 Risorse e quote dei Work su Kubernetes: Guaranteed, "mai" contro "ora"

## Contesto

Su Docker `blueprint.cpus`/`memory` sono limiti duri (`--cpus`, `--memory`, default 2 / 4g) e un
container parte subito o non parte. Su Kubernetes un Pod può restare `Pending` per risorse
mancanti, essere evicted per pressione sul nodo o ucciso per OOM, e il namespace agenti può avere
una ResourceQuota. Il controller ha RBAC solo sul namespace agenti: non legge i Node, quindi non sa
se un Pod entrerebbe in qualche nodo. Il dominio (`WorkspaceDefinition`, regole) non si tocca.

## Decisione

1. **QoS Guaranteed**: `blueprint.cpus`/`memory` → `limits`, con `requests` = `limits`. Default nei
   values del chart (`agents.resources`, 2 CPU / 4Gi come Docker); il blueprint li sovrascrive.
   Niente Burstable né rapporto requests/limits.
2. **Ephemeral storage dichiarato**: `requests` = `limits.ephemeral-storage` = somma dei `sizeLimit`
   di `/tmp` e `/cache` più un margine per i log (values). Riempire il disco porta all'eviction del
   Pod, non al degrado del nodo.
3. **ResourceQuota opzionale** dal chart (`agents.quota.enabled: false` di default) su `requests.cpu`,
   `requests.memory`, `pods`, `persistentvolumeclaims`, `requests.storage`. Nessun `LimitRange`: ogni
   Pod dichiara già le sue risorse. Il Role del controller aggiunge `resourcequotas` get/list.
4. **"Non entrerà mai" contro "non entra ora"**:
   - *mai*: `requests` dell'ambiente > `hard` della ResourceQuota. Il readiness check per ambiente dà
     `problem`; `provision` fallisce come `policy_denied`, nessun retry.
   - *ora*: `exceeded quota` alla `create`, o `Unschedulable` oltre il timeout (5 min, ADR 0008) →
     `infrastructure` con `safeToRetry: true`, backoff del core fino a `maxAttempts`.
   - Un Pod troppo grande per qualunque nodo non si distingue da "cluster pieno ora": è trattato come
     *ora*, il messaggio dello scheduler va nell'errore.
5. **Fallimenti durante un'esecuzione** (Pod `unhealthy`, ADR 0008):
   - `Evicted` (pressione sul nodo, preemption) → `infrastructure`, ritentabile;
   - `OOMKilled` → `infrastructure` **non** ritentabile, messaggio "alzare `blueprint.memory`";
   - `DeadlineExceeded` → come la scadenza su Docker.
6. **Pending consuma vita utile**: `activeDeadlineSeconds` = `expiresAt - now` alla `create`; il Pod
   non vive mai oltre `expiresAt`. Il core non cambia.
7. **PVC del workspace**: dimensione e StorageClass solo dai values (default 10Gi), nessun override per
   `WorkspaceDefinition`; crescere = espansione manuale (`allowVolumeExpansion`).
8. **Nessuna pulizia automatica dei PVC archiviati**, come oggi per le cartelle: si documenta
   `kubectl delete pvc -l overlord.io/archived=true`. Gli archiviati contano nella quota PVC.
9. **Parallelismo**: `maxConcurrent` resta globale (values del chart); nessuno scheduler consapevole
   della capacità del cluster. Un cluster pieno produce errori ritentabili (punto 4); le NOTES
   suggeriscono capacità ÷ risorse per Work.

## Conseguenze

- Su un nodo piccolo entrano pochi Work (ogni Work riserva 2 CPU / 4Gi), ma non ci sono eviction per
  memoria né throttling imprevedibili.
- Un blueprint troppo grande per ogni nodo si scopre solo dopo i retry, leggendo il messaggio dello
  scheduler, non in anticipo.
- Senza retention, i PVC archiviati si accumulano: la pulizia è manuale.
