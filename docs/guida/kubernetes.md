# Overlord su Kubernetes

Guida per installare e gestire Overlord con il chart Helm in `charts/overlord/`. Descrive ciò che il
chart e il backend fanno oggi; le decisioni stanno negli ADR
[0008](../adr/0008-backend-kubernetes-pod.md)–[0014](../adr/0014-chart-helm.md). Per Docker Compose
vedi [Docker Compose](../compose.md).

Com'è fatto: il **controller** gira in un Deployment (una replica) nel namespace della release; ogni
ambiente di un Work è un **Pod** nel namespace degli agenti (`<release>-agents`), con un **PVC** per
il workspace del Work. Il backend `kubernetes` è l'unico registrato dal seed del chart; non c'è DinD.

## Prerequisiti

- **Kubernetes ≥ 1.30** (`kubeVersion: ">=1.30.0-0"` nel chart): exec WebSocket v5 e Pod Security
  admission.
- **StorageClass** con provisioning dinamico: una per il PVC del controller e una per i workspace dei
  Work. Se non indichi nulla si usa quella di default del cluster. Una StorageClass che non esiste fa
  fallire `helm install` con un messaggio che elenca quelle disponibili (il controllo si salta con
  `helm template`, dove il cluster non è raggiungibile).
- **CNI che applica le NetworkPolicy**, solo se accendi `networkPolicy.enabled` (vedi
  [Rete e isolamento](#rete-e-isolamento)).
- `helm` 3 e `kubectl` sul tuo computer.
- Le immagini del controller e dell'agente, per default `ghcr.io/petretiandrea/overlord` e
  `ghcr.io/petretiandrea/overlord-agent`. Un tag `vX.Y.Z` le pubblica su GHCR
  (`.github/workflows/release.yml`); il **chart no**: non c'è registry OCI né repo Helm.

## Installazione

Dal checkout del tag che vuoi installare (il subchart `stakater/application` è già vendorizzato in
`charts/overlord/charts/`, non serve `helm dependency build`):

```sh
git clone https://github.com/petretiandrea/overlord.git && cd overlord
git checkout vX.Y.Z

helm install overlord ./charts/overlord \
  --namespace overlord --create-namespace
```

Il workflow di rilascio pubblica il chart anche come artefatto OCI, con la stessa versione del tag
(`helm registry login ghcr.io` se il pacchetto è privato):

```sh
helm install overlord oci://ghcr.io/petretiandrea/charts/overlord --version X.Y.Z \
  --namespace overlord --create-namespace
```

Il namespace del controller può avere l'etichetta Pod Security `restricted`: i Pod del controller
sono pensati per rispettarla (in CI è provato). Il chart non la imposta sul tuo namespace.
Il namespace degli agenti, invece, lo crea il chart con `pod-security.kubernetes.io/enforce:
restricted` e l'annotazione `helm.sh/resource-policy: keep` (sopravvive a `helm uninstall`).

Le NOTES stampate da Helm dicono come raggiungere la UI e come leggere il token API:

```sh
kubectl -n overlord port-forward svc/overlord 3000:3000
kubectl -n overlord get secret overlord-secrets \
  -o jsonpath='{.data.OVERLORD_API_TOKEN}' | base64 -d
```

Apri `http://127.0.0.1:3000/` e inserisci il token, poi prosegui con [Primi passi](primi-passi.md).

### Values principali

I values di default e i loro commenti stanno in `charts/overlord/values.yaml`. Quelli che di solito
si cambiano:

| Value                                                                                      | Default                                                              | A cosa serve                                                                                                 |
| ------------------------------------------------------------------------------------------ | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `maxConcurrent`                                                                            | `2`                                                                  | Work in parallelo (1–32), vedi [Dimensionamento](#dimensionamento-di-maxconcurrent)                          |
| `agents.namespace.create` / `.name`                                                        | `true` / `<release>-agents`                                          | Crea il namespace agenti o usa uno già esistente (le etichette Pod Security allora sono tue)                 |
| `agents.resources.cpus` / `.memory`                                                        | `"2"` / `4Gi`                                                        | Risorse di un Pod agente (requests = limits); `blueprint.cpus`/`memory` le sovrascrivono                     |
| `agents.resources.tmpSizeLimit`, `.cacheSizeLimit`, `.logMargin`                           | `1Gi`, `4Gi`, `512Mi`                                                | Ephemeral storage del Pod: `/tmp` + `/cache` + margine per i log                                             |
| `agents.workspace.storageClass`                                                            | `""` (default cluster)                                               | StorageClass dei PVC dei Work                                                                                |
| `agents.workspace.size`                                                                    | `10Gi`                                                               | Dimensione del PVC di ogni Work (uguale per tutti)                                                           |
| `agents.workspace.accessMode`                                                              | `ReadWriteOnce`                                                      | Accetta anche `ReadWriteOncePod` (non verificato, vedi [Compatibilità](#compatibilità))                      |
| `agents.workspace.fsGroup`                                                                 | `1000`                                                               | Gruppo proprietario del volume; vuoto lascia decidere alla piattaforma                                       |
| `agents.readyTimeoutSeconds`                                                               | `300`                                                                | Quanto un Pod può restare non schedulabile durante `provision`                                               |
| `agents.imagePullSecrets`                                                                  | `[]`                                                                 | Secret (nel namespace agenti) per scaricare le immagini agente                                               |
| `agents.image.repository` / `.tag`                                                         | `ghcr.io/petretiandrea/overlord-agent` / `""`                        | Immagine dell'ambiente seed; tag vuoto = `appVersion` del chart                                              |
| `agents.quota.enabled` e `.cpu`, `.memory`, `.pods`, `.persistentvolumeclaims`, `.storage` | `false`                                                              | ResourceQuota opzionale del namespace agenti                                                                 |
| `controller.persistence.storageClass`, `.storageSize`, `.existingClaim`                    | `null`, `10Gi`, `""`                                                 | PVC del controller (database e stato dei Work); `existingClaim` va accompagnato da `name` con lo stesso nome |
| `controller.deployment.image.repository` / `.tag` / `.pullPolicy`                          | `ghcr.io/petretiandrea/overlord`, versione del chart, `IfNotPresent` | Immagine del controller                                                                                      |
| `orchestration.network`                                                                    | `""` (= `egress`)                                                    | Rete dell'ambiente seed: `egress` o `isolated` (richiede `networkPolicy.enabled`, altrimenti il render fallisce)                                                             |
| `orchestration.config`                                                                     | `{}`                                                                 | Fusione profonda sul seed `orchestration.json` (mappe unite, liste e scalari sostituiti)                     |
| `executionPort`                                                                            | `8081`                                                               | Porta del listener d'esecuzione, raggiunta solo dagli agenti                                                 |

`kubernetes.json` (la configurazione del backend: namespace, ServiceAccount, `pvc`, `resources`,
`readyTimeoutSeconds`, `networkPolicy.enabled`, `imagePullSecrets`) è una ConfigMap generata dal
chart da questi values e riletta a ogni avvio del controller. Il controller rifiuta chiavi sconosciute
(per refusi): non scriverla a mano, cambia i values.

Il seed `orchestration.json` è copiato **una sola volta** nel volume dati al primo avvio: dopo, la
configurazione la gestisce la UI e cambiare `orchestration.*` o `maxConcurrent` in un upgrade non la
modifica più. Il seed registra un solo ambiente (`codex-default`, backend `kubernetes`), un workspace
`empty` per Work e la retention dei workspace (archiviazione dopo 48 ore).

## Segreti

Senza `secrets.existingSecret` il chart crea `<release>-secrets` con un `OVERLORD_API_TOKEN` generato
la prima volta e **conservato** agli upgrade e a `helm uninstall` (usa `lookup` e
`helm.sh/resource-policy: keep`).

Con `helm template` o Argo CD `lookup` è vuoto: il token verrebbe rigenerato a ogni render. In quei
casi, e ogni volta che vuoi gestire tu il Secret, creane uno con la chiave `OVERLORD_API_TOKEN` (più
eventuali altre variabili d'ambiente del controller: il Secret è letto per intero con `envFrom`):

```sh
kubectl -n overlord create secret generic overlord-api \
  --from-literal=OVERLORD_API_TOKEN="$(openssl rand -hex 32)"

helm install overlord ./charts/overlord --namespace overlord \
  --set secrets.existingSecret=overlord-api \
  --set global.secrets.existingSecret=overlord-api
```

**Il nome va ripetuto due volte**: un subchart non legge i values del padre, quindi serve anche
`global.secrets.existingSecret`. Se i due valori differiscono, il chart si ferma con un messaggio.

### Claude

Claude Code usa solo un **token OAuth** (nessuna API key: `ANTHROPIC_API_KEY` non è supportata).
Sul tuo computer esegui `claude setup-token` e incolla il token in **Connessioni → Claude Code**
(o nella Configurazione guidata). In alternativa il controller usa `CLAUDE_CODE_OAUTH_TOKEN` se
presente nel suo ambiente, per esempio come chiave dell'`existingSecret`; un token salvato dalla UI ha
la precedenza.

### Codex

Codex usa il login ChatGPT, che si fa **dalla UI** (Connessioni → Codex, login con codice
dispositivo). Non c'è nulla da mettere nei values. Il controller ne conserva l'`auth.json` nel volume
dati e ne dà una copia fresca a ogni esecuzione, poi riprende il file rinnovato
([ADR 0009](../adr/0009-login-codex-in-lease.md)). Conseguenze:

- **Un solo Work Codex alla volta** (lease fisso a 1, non configurabile). Gli altri restano in coda
  con un motivo visibile, non falliscono. Claude e gli altri agenti restano paralleli.
- Se il token rinnovato non torna al controller (Pod morto, riavvio del controller durante
  l'esecuzione), il login risulta «login richiesto» e l'esecuzione fallisce come `policy_denied`,
  senza ritentare: rifai il login dalla UI.

## Esposizione

Il Service del controller ha due porte: `http` (`3000`: UI, API, webhook) ed `execution`
(`executionPort`: solo agenti). **Non esporre mai la seconda.**

- **Ingress** (spento di default): `controller.ingress.enabled`, `ingressClassName`, `hosts` (con
  `servicePort: http`), `annotations`, `tls`. Espone solo la porta `http`.
- **cloudflared** (spento di default): `cloudflared.enabled: true`. Il token del tunnel sta in un
  Secret già esistente con la chiave `token`; il nome è in
  `cloudflared.deployment.env.TUNNEL_TOKEN.valueFrom.secretKeyRef.name` (default `cloudflared-token`).
  Nel tunnel punta a `http://<release>.<namespace>.svc:3000`, mai alla porta d'esecuzione.
- **Port-forward**: senza Ingress, `kubectl port-forward` come nelle NOTES.

La NetworkPolicy del controller (solo con `networkPolicy.enabled`) lascia aperta a tutti la porta
`http` e apre la porta d'esecuzione al solo namespace agenti. Se il tuo Ingress controller ha
selettori diversi, la porta `http` non è toccata.

## Rete e isolamento

Con `networkPolicy.enabled: true` il chart crea nel namespace agenti:

- `…-agents-deny-ingress`: nessuno raggiunge un Pod agente via rete (l'exec passa da API server e
  kubelet);
- `…-agents-isolated`: gli ambienti `isolated` non hanno rete, né DNS né controller;
- `…-agents-egress`: gli ambienti `egress` raggiungono internet, il DNS (`networkPolicy.dns`,
  default `kube-system` con `k8s-app: kube-dns`) e la **sola** porta d'esecuzione del controller; non
  raggiungono i range in `networkPolicy.excludedCidrs` (privati, link-local, tra cui il metadata
  `169.254.169.254`). Svuota la lista per consentirli (per esempio un Git self-hosted su IP privato);
  `networkPolicy.extraEgress` aggiunge regole grezze.

> **Attenzione: isolamento solo apparente.** Le NetworkPolicy sono accettate da qualunque cluster ma
> **applicate solo se il CNI le fa rispettare**. Con `networkPolicy.enabled: true` su un CNI che le
> ignora il chart si installa senza errori e gli ambienti `isolated` e `egress` **non sono isolati**.
> Verifica il tuo CNI prima di fidarti, per esempio avviando un Work `isolated` che tenti una
> connessione.

Con `networkPolicy.enabled: false` (default) l'`egress` non è filtrato e il backend **rifiuta gli
ambienti `isolated`**: la validazione della definizione fallisce con «La rete 'isolated' richiede le
NetworkPolicy del chart». Un ambiente senza `network` è trattato come `isolated`, quindi anche lui è
rifiutato; il seed del chart usa `egress` (o `orchestration.network`).

## Dimensionamento di `maxConcurrent`

Ogni Work in esecuzione è un Pod con `agents.resources` come requests **e** limits (QoS Guaranteed).
Il controller non legge i Node e non conosce la capacità: `maxConcurrent` è globale e fisso.
Scegli `maxConcurrent × requests` sotto ciò che il cluster sa schedulare (e sotto `agents.quota`, se
accesa). Le NOTES di Helm stampano il conto in CPU.

Se non entra, il Pod resta `Pending` fino a `agents.readyTimeoutSeconds` e poi il Work fallisce con
un errore ritentabile (riprova col backoff del motore); lo stesso per `exceeded quota`. Se invece le
requests di un ambiente superano la `hard` della ResourceQuota, il Work fallisce subito e non si
riprova. Un Pod ucciso per OOM non si riprova: alza `blueprint.memory`. Ricorda che i Work Codex sono
comunque serializzati dal lease.

## Upgrade con drain

```sh
helm upgrade overlord ./charts/overlord --namespace overlord \
  --atomic --timeout 40m
```

Prima di sostituire il controller, un Job `pre-upgrade` (`<release>-drain`) chiama `/engine/drain`:
il motore smette di accettare Work e aspetta quelli in corso, fino a `upgrade.drainTimeout`
(default `30m`). Se scade, riprende il motore (`/engine/resume`) e il Job fallisce: l'upgrade non è
applicato. `--timeout` di Helm (default 5 minuti) **deve essere maggiore** di `upgrade.drainTimeout`:
con il default abbandonerebbe il drain. Le NOTES stampano il valore consigliato (drain + 10 minuti).
`kubectl -n overlord logs job/overlord-drain` mostra cosa ha fatto.

Il Pod del controller porta `OVERLORD_RELEASE_REVISION`, quindi ogni `helm upgrade` lo sostituisce e
rilegge le ConfigMap. La strategia è `Recreate`. Anche l'eliminazione semplice del Pod fa un drain
(`preStop`, fino a circa 100 secondi, `terminationGracePeriodSeconds: 120`): i Work più lunghi sono
interrotti. `helm upgrade` evita questo limite.

`helm uninstall` lascia il PVC del controller, il Secret generato e il namespace agenti
(`helm.sh/resource-policy: keep`).

### Disinstallare e reinstallare

- **Stesso nome di release, stesso namespace** (provato in CI): `helm install` riadotta da solo il
  namespace agenti, il Secret (stesso token API) e il PVC (stessi dati).
- **Stesso nome di release, namespace diverso del controller**: Helm rifiuta con `invalid ownership
  metadata` sul Namespace `<release>-agents`, che è cluster-scoped e ricorda il namespace della release
  che lo ha creato. Sposta l'annotazione e reinstalla (provato in CI):

  ```sh
  kubectl annotate namespace <release>-agents meta.helm.sh/release-namespace=<nuovo-namespace> --overwrite
  helm install <release> ./charts/overlord --namespace <nuovo-namespace>
  ```

  Il Secret e il PVC stanno nel namespace del controller: nel nuovo namespace ne nascono di nuovi
  (token nuovo, dati vuoti). Per tenere i vecchi, ricreali nel nuovo namespace prima dell'install.
- **Rimozione completa**: dopo `helm uninstall` cancella a mano ciò che resta (i PVC dei Work
  archiviati sono nel namespace agenti e se ne vanno con lui):

  ```sh
  kubectl delete namespace <release>-agents
  kubectl -n <namespace> delete secret <release>-secrets pvc <release>-data
  ```

## Pulizia dei PVC archiviati

Ogni Work ha un PVC. Quando il workspace è archiviato (per retention o dalla UI) il PVC è solo
etichettato `overlord.io/archived=true`: **nessuna pulizia automatica**, il controller non ha il
permesso di elencarli né di cancellarli. I PVC archiviati contano nella quota
`agents.quota.persistentvolumeclaims` e occupano storage. Vanno rimossi a mano:

```sh
kubectl -n overlord-agents get pvc -l overlord.io/archived=true
kubectl -n overlord-agents delete pvc -l overlord.io/archived=true
```

(`overlord-agents` è `<release>-agents` o `agents.namespace.name`.) Cancellare elimina i file di quei
Work in modo definitivo.

## Compatibilità

### Verificato in CI

Il job `kubernetes` di `.github/workflows/ci.yml` gira a ogni push e PR su **kind a un nodo, CNI
kindnet**, con **Kubernetes 1.30** (`kindest/node:v1.30.13`) e con l'**ultima** versione che kind
offre:

- contract suite del backend con il Role e i manifest del chart: provision idempotente, Pod Security
  `restricted`, preflight dei permessi, dry-run, nessun segreto in argv né in `/proc/*/cmdline`,
  riaggancio dell'exec dopo l'interruzione della connessione all'API server (proxy TCP di test),
  PVC che sopravvive a un nuovo Pod e scrivibile dall'utente non root, ResourceQuota (`policy_denied`),
  Pod non schedulabile, OOM, pull di un tag inesistente;
- `helm install` del chart (controller sotto Pod Security `restricted`, con `networkPolicy.enabled`),
  risposta di `/health`, `helm upgrade --atomic` con il Job di drain e conservazione del token API,
  errore chiaro su StorageClass inesistente;
- `helm lint` e `kubeconform` sui values di default e con tutto acceso.

### Non verificato

Non c'è nessun test in CI su:

- **GKE Autopilot**, **OpenShift** (il chart non assume un UID fisso per gli agenti, ma il controller
  imposta `runAsUser: 1000`; non è stato provato con le SCC);
- **`ReadWriteOncePod`** (accettato da `agents.workspace.accessMode`, mai provato);
- **CNI diversi da kindnet** (Calico, Cilium, …) e quindi l'effettiva applicazione delle
  NetworkPolicy fuori da kindnet. Anche su kindnet i test di rete
  (`test/kubernetes-network-kind.test.ts`: `isolated`, `egress`, controller solo sulla porta
  d'esecuzione) **non girano in CI**: servono `OVERLORD_K8S_NETWORK=1`, che il workflow non imposta;
  il chart è provato con le policy attive solo per l'installazione;
- **cluster multi-nodo**;
- **timeout idle di proxy e load balancer** davanti all'API server sugli `exec` lunghi: il backend
  riaggancia lo stream interrotto (provato con un proxy di test), ma non è provato con un
  load balancer reale.

### Limiti noti

- **Nessun test in CI di un Work completo su cluster** con il chart: la CI prova il backend, il
  chart installato e l'upgrade, ma non un Work dall'inizio alla fine (controller nel cluster che
  avvia un Pod agente ed esegue Codex o Claude).
- **`initialize` e `maxAgeHours` sono rifiutati** nelle definizioni di ambiente Kubernetes: il
  backend non costruisce né ricostruisce immagini. Metti i passi in un'immagine tua indicata in
  `blueprint.base` e aggiorna il tag. Per il toolchain (Go, Python) il controller usa le varianti
  pubblicate dell'immagine agente (`-go`, `-python`, `-go-python`) quando l'ambiente usa
  l'immagine agente del chart.
- **Nessuna build di immagini** da parte del chart o del backend. Il chart si installa dal checkout
  o dal pacchetto OCI su GHCR (non provato in CI: richiede un tag vero).
- `configuration` dell'ambiente non ha opzioni su Kubernetes: qualunque chiave è rifiutata.
- Nessuna pulizia automatica dei PVC archiviati (vedi sopra); dimensione e StorageClass dei PVC
  dei Work sono solo nei values, uguali per ogni Work.
