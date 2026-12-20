# 0013 Contract suite del backend Kubernetes su kind

## Contesto

La contract suite di `ExecutionBackend` (§567 del design) gira senza modifiche su Fake e Docker, ma
riceve come workspace una cartella sull'host: su Kubernetes il workspace è un PVC che il controller
non monta mai (ADR 0008). Le research su exec, rete e quote hanno solo letto la documentazione: il
comportamento reale (stdin/EOF v5, riaggancio dello stream, NetworkPolicy, Pod Security `restricted`,
Pending, dry-run) va provato su un cluster vero in CI, senza registry e senza cloud.

## Decisione

1. **Una sola suite comune**, spostata in un modulo riusabile: ogni backend fornisce la coppia
   backend + workspace di prova (cartella per Docker/Fake, PVC creato dalla fixture per Kubernetes).
   Le asserzioni restano identiche.
2. **La suite comune cresce** con i casi della porta `exec` validi ovunque: stdin con EOF, exit code
   diverso da zero, cancel che uccide l'intero process group (figli inclusi). Girano su Fake, Docker
   e Kubernetes.
3. **Suite solo Kubernetes** per il resto: NetworkPolicy (`isolated` senza rete; `egress` verso
   internet sì, reti private e `169.254.169.254` no, controller solo sulla porta d'esecuzione), Pod
   Security `restricted` applicata, PVC `WaitForFirstConsumer`, "mai" (`policy_denied` con
   ResourceQuota piccola), "ora" (Unschedulable → `infrastructure` ritentabile, timeout di test
   corto), OOMKilled non ritentabile, pull fallito su tag inesistente, dry-run del readiness check,
   nessun segreto in argv o `/proc/*/cmdline`.
4. **Permessi reali**: il backend gira dal runner con il token di un ServiceAccount che ha solo il
   Role namespace-scoped degli agenti, nel namespace etichettato `enforce: restricted`. Namespace,
   Role ed etichette vengono dagli stessi manifest che il chart riusa. Il controller non è nel cluster:
   la suite prova il backend, l'installazione Helm si prova a parte.
5. **Riaggancio dello stream** provato con un proxy TCP in Node, dentro il test, tra backend e API
   server: il test taglia le connessioni durante un `exec` lungo e verifica output completo, senza
   duplicati, ed exit code corretto.
6. **Cluster**: kind a un nodo, CNI kindnet di default (applica le NetworkPolicy da kind v0.24);
   Calico solo se un caso di rete fallisce. Immagine agente costruita nel job e caricata con
   `kind load docker-image` (`imagePullPolicy: IfNotPresent`); immagini pubbliche con pull normale.
7. **CI**: job `kubernetes` accanto a `docker`, su ogni push e PR, `timeout-minutes: 30`, matrice
   sulla versione minima supportata (**Kubernetes 1.30**: exec WebSocket v5 di default, Pod Security
   admission GA) e sull'ultima disponibile su kind.

## Conseguenze

- Kubernetes < 1.30 non è supportato.
- Restano non verificati, e la guida Kubernetes lo dice in una sezione "Compatibilità" (verificato
  in CI / non verificato): timeout idle di load balancer e proxy davanti all'API server sugli exec
  lunghi, GKE Autopilot, OpenShift, RWOP, CNI diversi da kindnet, multi-nodo.
- Vincolo per OpenShift (SCC con UID casuale): immagini e manifest non assumono un UID fisso, niente
  `runAsUser` obbligatorio.
- Il Role usato dai test e quello del chart non possono divergere: vengono dalla stessa sorgente.
