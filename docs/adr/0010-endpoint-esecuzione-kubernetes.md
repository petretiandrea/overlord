# 0010 Endpoint d'esecuzione su Kubernetes: Service interno, porta separata, credenziali per esecuzione via stdin

## Contesto

Durante un'esecuzione l'agente chiama il controller: strumenti MCP (`/execution-tools`), Linear
(`/execution-linear`) e broker GitHub (`/execution-github-credentials`). Oggi queste rotte stanno
sulla stessa porta di UI, API e webhook, protette solo dal token d'esecuzione
(`OVERLORD_REPOSITORY_TOOLS_TOKEN`), che nasce all'avvio dell'esecuzione, vive in memoria e si
revoca al rilascio. Su Kubernetes l'agente gira in un Pod del namespace agenti, avviato via
`pods/exec`, che non ha un campo env: l'unico env impostabile alla creazione è quello del Pod,
immutabile per tutta la vita del Work. L'ADR 0004 vieta i segreti in argv, e l'argv di `pods/exec`
finisce nell'audit log dell'API server.

## Decisione

1. **Service interno**: gli agenti raggiungono il controller solo tramite un Service ClusterIP.
   Il chart imposta `OVERLORD_EXECUTION_TOOLS_URL=http://<release>-execution.<namespace>.svc:<porta>`
   (suffisso `.svc`, mai `cluster.local`). L'Ingress non porta mai traffico degli agenti.
2. **Porta separata**: con `OVERLORD_EXECUTION_PORT` impostata, le rotte d'esecuzione stanno su un
   secondo listener e spariscono dalla porta principale. Il chart lo accende; senza la variabile
   resta una sola porta (Compose invariato). Così le NetworkPolicy, che filtrano per porta, possono
   dare al namespace agenti solo l'endpoint d'esecuzione.
3. **Token per esecuzione**: il token d'esecuzione resta per esecuzione, in memoria, revocato al
   rilascio. Non entra nel Secret del Work.
4. **Due vie per l'env**:
   - **Secret del Work → `envFrom`** all'avvio del Pod: solo le credenziali stabili per la vita del
     Work (token OAuth di Claude, identità git).
   - **stdin dell'exec**: le variabili per esecuzione (token d'esecuzione, URL dell'endpoint e del
     broker GitHub, `auth.json` Codex in lease, ADR 0009). Il wrapper `setsid` le legge da stdin,
     le scrive in un file 0600 su `/tmp` (`emptyDir`), le esporta e cancella il file prima di
     lanciare l'agente. Per l'agente sono normali variabili d'ambiente, come con `docker exec -e`.
   - L'adapter non rimanda su stdin le chiavi già presenti nel Secret; i runtime agente non cambiano.
5. **Restart del controller**: i token in memoria si perdono, le chiamate in corso falliscono
   (connessione rifiutata/resettata), nessuna persistenza né retry. Il core fa già fallire quelle
   esecuzioni e il rilascio passa dal drain.
6. **HTTP in chiaro nel cluster**: nessun TLS gestito dal chart su questo tratto; la protezione è
   porta separata + NetworkPolicy. Mesh o TLS restano a chi gestisce il cluster.
7. **URL unico**: `OVERLORD_EXECUTION_TOOLS_URL` resta globale. Controller su Kubernetes con ambienti
   SSH esterni è fuori scope.

## Conseguenze

- Corregge la decisione 5 di "Controller, rilascio e segreti su Kubernetes": il Secret del Work non
  contiene il token d'esecuzione né gli URL, solo le credenziali stabili.
- Una credenziale stabile ruotata a Work in corso non raggiunge il Pod (già fuori scope).
- Il wrapper exec diventa anche il punto in cui l'env per esecuzione entra nel processo: va coperto
  dalla contract suite su kind (nessun segreto in argv né in `/proc/*/cmdline`).
- L'isolamento di rete degli agenti può ragionare su una sola porta del controller.

> Nota (ADR 0014): il punto 1 è corretto. Non c'è un Service `<release>-execution` separato: un solo
> Service con le porte `http` ed `execution`, quindi
> `OVERLORD_EXECUTION_TOOLS_URL=http://<release>.<namespace>.svc:<executionPort>`.
