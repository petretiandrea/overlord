# Exec affidabile nei Pod via API Kubernetes da Node

Ricerca per [#8](https://github.com/petretiandrea/overlord/issues/8) (mappa [#3](https://github.com/petretiandrea/overlord/issues/3)). Domanda: come implementare `ExecutionBackend.exec` (`packages/core/src/application/execution-ports.ts`) su un Pod, con `input` su stdin, `onLine`, exit code e cancel via `AbortSignal`, su un cluster conforme qualsiasi.

## Risposta in breve

Usare `Exec` di `@kubernetes/client-node` (WebSocket, protocollo `v5.channel.k8s.io`) per **trasportare** i dati. Non affidargli però la **vita del processo**. Una sessione exec non sopravvive al client: quando la connessione cade il processo remoto continua a girare, e la sessione non si può riprendere. Quindi:

1. **Ogni comando parte dentro un piccolo wrapper shell** nel Pod. Il wrapper scrive il PGID e, alla fine, l'exit code in file con chiave `executionId`.
2. **Il cancel è un secondo exec** che manda `kill` al process group (TERM, poi KILL). L'ultima rete di sicurezza è distruggere il Pod, come fa oggi il backend Docker.
3. **Le esecuzioni lunghe (turni agente) sono "detached"**. Il processo scrive l'output in un file nel Pod e il controller lo legge con un exec `tail` da un offset. Se lo stream cade, o il controller riparte, ci si ricollega dall'offset. L'exit code si legge dal file.

Un agente/sidecar nel Pod che si collega al controller resta un'alternativa futura, non necessaria ora.

## Fatti verificati

### Client Node e protocollo

- `Exec.exec(namespace, pod, container, command, stdout, stderr, stdin, tty, statusCallback?, { pingIntervalMs? })` restituisce il `WebSocket`. Chiama `/api/v1/namespaces/{ns}/pods/{pod}/exec`. Non accetta un `AbortSignal`: il cancel lato client è `ws.close()`. Fonte: [src/exec.ts](https://github.com/kubernetes-client/javascript/blob/main/src/exec.ts).
- Il client offre i sottoprotocolli `v5`, `v4`, `v3`, `v2` e `channel.k8s.io`. Ogni frame ha come primo byte il numero del canale: 0 stdin, 1 stdout, 2 stderr, 3 status/errore, 4 resize. Fonte: [src/web-socket-handler.ts](https://github.com/kubernetes-client/javascript/blob/main/src/web-socket-handler.ts).
- **Fine dello stdin.** Con v5, alla fine dello stdin il client invia il frame CLOSE `[255, 0]` e lascia la socket aperta: si possono ancora ricevere output ed exit code. **Con v4 o inferiori, invece, chiude tutta la WebSocket** (`ws.close()`), e si perdono output ed exit code (stessa fonte). Per noi è determinante: i runtime Claude/Codex passano il prompt su stdin e aspettano EOF (`packages/claude/src/runtime.ts`). Serve quindi v5, oppure niente stdin diretto (vedi sotto).
- v5 e il CLOSE nascono dal [KEP-4006](https://github.com/kubernetes/enhancements/blob/master/keps/sig-api-machinery/4006-transition-spdy-to-websockets/README.md) per correggere [kubernetes#89899](https://github.com/kubernetes/kubernetes/issues/89899). È alpha in 1.29 e **beta, attivo di default, da 1.30**. GA previsto in 1.38. L'apiserver traduce WebSocket→SPDY verso il kubelet; da 1.36 il kubelet può farlo da sé. Su server più vecchi la negoziazione v5 fallisce.
- **Exit code.** Da v4 il canale 3 porta un `metav1.Status` JSON. Il successo è `status: "Success"`. Un exit code diverso da zero è `reason: "NonZeroExitCode"`, con `details.causes[{reason:"ExitCode", message:"<n>"}]`. Fonti: [apimachinery remotecommand](https://pkg.go.dev/k8s.io/apimachinery/pkg/util/remotecommand), [client-go v4.go](https://github.com/kubernetes/client-go/blob/master/tools/remotecommand/v4.go). Con v4 e v5 il kubelet scrive **sempre** uno Status alla fine. Se lo Status manca, la connessione si è interrotta: non è un exit code 0 ([kubernetes#137404](https://github.com/kubernetes/kubernetes/pull/137404)). Nel client Node lo Status arriva via `statusCallback`; `handleStandardStreams` fa `JSON.parse` senza try/catch.
- **RBAC.** Serve `create` su `pods/exec`. Da 1.35 è attivo di default un controllo sintetico `CREATE` sull'upgrade WebSocket (`AuthorizePodWebsocketUpgradeCreatePermission`, KEP-4006): non basta più `get`.

### Il processo remoto non muore quando cade lo stream

- Chiudere il client exec (kubectl, WebSocket) **non uccide** il comando nel container. kubelet, CRI e runc non inviano segnali. Fonti: [kubectl#1076](https://github.com/kubernetes/kubectl/issues/1076) e [runc#3359](https://github.com/opencontainers/runc/issues/3359). Il secondo nota che anche i probe exec "scaduti" si accumulano per lo stesso motivo. Il backend Docker conferma lo stesso comportamento (commento in `packages/docker/src/execution-backend.ts`: "Killing docker exec's client does not stop its remote command").
- Senza tty, l'unico segnale lato remoto è lo **stdin che va in EOF**. Il pattern "orphan watchdog" (il processo termina se stdin è EOF o se cambia il parent) è usato da [skypilot#10958](https://github.com/skypilot-org/skypilot/pull/10958).
- Conseguenza: il cancel affidabile deve essere esplicito. Si fa con un secondo exec `kill -TERM -<pgid>`, poi `kill -KILL` dopo un periodo di grazia. Se il Pod non risponde, si cancella il Pod.

### Timeout di connessione

- Il kubelet `streamingConnectionIdleTimeout` (default 4h) è **deprecato e senza effetto** ([kubelet config](https://kubernetes.io/docs/reference/config-api/kubelet-config.v1beta1/)). `runtimeRequestTimeout` (2m) esclude esplicitamente exec, attach e logs.
- L'idle timeout reale sta nel runtime. containerd ha `stream_idle_timeout` con default `4h` ([containerd CRI config](https://containerd.io/docs/2.3/cri/config/)); CRI-O ha lo stesso default ([crio.8](https://github.com/cri-o/cri-o/blob/main/docs/crio.8.md)). È un timeout di **inattività**, non una durata massima.
- **Regressione 1.30–1.32.** Sessioni exec WebSocket inattive cadevano dopo circa 5 minuti ([kubernetes#128314](https://github.com/kubernetes/kubernetes/issues/128314)). Causa: l'apiserver rispondeva ai ping del client senza inoltrare traffico verso il runtime. La correzione ([PR #130126](https://github.com/kubernetes/kubernetes/pull/130126), milestone 1.33) aggiunge un ping SPDY ogni 5s nel translator. I backport su minor precedenti non sono confermati.
- **Load balancer davanti all'apiserver.** AWS NLB ha un idle di 350s di default, configurabile tra 60 e 6000s, e scarta il flusso in silenzio ([AWS NLB](https://aws.amazon.com/about-aws/whats-new/2024/09/aws-network-load-balancer-tcp-idle-timeout/)). Gli ALB GCP hanno timeout di backend e limiti propri sulle WebSocket ([request distribution](https://docs.cloud.google.com/load-balancing/docs/https/request-distribution)). Il ping WebSocket del client (`pingIntervalMs`, per esempio 30s) mantiene la connessione attiva verso il LB. Non sostituisce però l'invarianza alla disconnessione: rolling upgrade dell'apiserver, failover del LB o restart del controller chiudono comunque lo stream.
- Non esiste un timeout massimo documentato per la durata di una sessione exec attiva. In pratica la durata è limitata dalla rete. Esecuzioni di ore su un singolo stream sono possibili ma **non affidabili**.

### Riconnessione dopo restart del controller

- Una sessione exec non si può riprendere: non ha un ID e non esiste un'API di riattacco. Il KEP-4006 e le API `pods/exec`/`pods/attach` non lo prevedono. `pods/attach` si collega al processo **principale** del container, non a un exec.
- L'unico stato che sopravvive sta nel Pod: file e processi. Per riprendere bisogna quindi rendere il processo indipendente dallo stream (`setsid`/`nohup`), con output ed exit code su file.

### Alternative valutate

| Opzione | Pro | Contro | Esito |
|---|---|---|---|
| Exec diretto, un comando per stream | Semplice, nessun componente nel Pod | Non sopravvive a disconnessioni o restart; cancel non nativo; stdin+exit code richiedono v5 | OK per comandi brevi (git, setup, probe) |
| **Exec + wrapper detached + `tail` da offset** | Nessun componente extra (serve solo `sh` nell'immagine); riprendibile; cancel con kill del pgid | Polling/tail su file; output duplicato su disco; occorre pulire i file | **Scelta per i turni agente** |
| Comando come processo principale del Pod (Job/Pod per turno) + `pods/log` | Exit code nello stato del container; i log restano dopo il restart del controller | Un Pod per comando contro un ambiente che ospita molti comandi; rotazione log del kubelet (`containerLogMaxSize` 10Mi, 5 file, [logging](https://kubernetes.io/docs/concepts/cluster-administration/logging/)) può perdere righe in follow; avvio lento | Scartata |
| Agente/sidecar nel Pod che si collega al controller (gRPC/WebSocket) | Protocollo nostro: riattacco, offset, segnali, heartbeat | Un binario da distribuire e versionare in ogni immagine; un canale di rete Pod→controller (NetworkPolicy, auth); superficie di sicurezza | Rimandata. È il modello di [agent-sandbox](https://github.com/kubernetes-sigs/agent-sandbox) (router HTTP verso il Pod) |

## Spec proposta per `KubernetesExecutionBackend.exec`

1. **Avvio.** Un exec (`v5.channel.k8s.io`) lancia `sh -c '<wrapper>'`. Il wrapper:
   - crea `/run/overlord/<execId>/`;
   - avvia il comando con `setsid` e `cwd`/env validati come nel backend Docker;
   - riceve stdin da `input.txt` (scritto prima tramite stdin dell'exec di avvio, chiuso con CLOSE v5) oppure da `/dev/null`;
   - redirige stdout+stderr su `out.log`;
   - scrive `pgid` e infine `exit` (con write+rename atomico).
   L'exec di avvio termina subito dopo aver scritto il pgid.
2. **Streaming.** Un secondo exec `tail -c +<offset> -F out.log` (oppure `tail --pid`) con `pingIntervalMs` ~30s. Il controller divide in righe, chiama `onLine`, tiene l'offset in byte (come `process.ts` già fa con `nextByte`) e lo persiste. Lo stream termina quando compare `exit`.
3. **Exit code.** Si legge da `exit`, non dallo Status dell'exec. Lo Status serve solo a rilevare errori del trasporto: se manca, la connessione è caduta e ci si ricollega.
4. **Disconnessione o restart.** Il controller ritrova `execId` dal database (allocazione o esecuzione attiva) e riapre `tail` dall'offset salvato. Se il Pod è sparito, l'esecuzione fallisce con `not_found`.
5. **Cancel (`AbortSignal`).** Exec `kill -TERM -<pgid>`, attesa (per esempio 10s), poi `kill -KILL -<pgid>`, quindi verifica del file `exit`. Se fallisce, `destroy` del Pod (semantica attuale di Docker).
6. **Pulizia.** La directory `/run/overlord/<execId>` viene rimossa dopo che il risultato è stato letto e salvato.

## Domande aperte

- **Contratto della porta.** `ExecutionBackend.exec` restituisce una `Promise` legata a un solo processo del controller. Per riprendere dopo un restart serve una porta diversa (`start`/`attach`/`result` con `execId`) oppure un `exec` idempotente per `executionId`. Va deciso in [#9](https://github.com/petretiandrea/overlord/issues/9) o nella spec del backend. Va deciso anche se `AgentRuntime.resume` (resume della sessione Claude/Codex) basta già come recupero, evitando il riattacco allo stream.
- **Versione minima del cluster.** Proposta: ≥1.30 (v5 attivo di default), consigliata ≥1.33 (fix del ping). Fallback per cluster più vecchi: niente stdin diretto, l'input passa da file scritto con un exec separato.
- **Requisiti dell'immagine.** Servono `sh`, `setsid`, `tail -F` e `kill` (busybox/coreutils). Va verificato sulle immagini blueprint attuali.
- **Output molto grandi.** Limite di dimensione per `out.log` e rotazione nel wrapper. Va deciso dove vive `/run/overlord`: `emptyDir` o il volume del workspace.
- **Validazione empirica.** Serve un test su kind/k3s e su un cluster gestito di: CLOSE v5 con `@kubernetes/client-node`, ping dietro LB, kill del pgid, riattacco dopo kill del controller.
