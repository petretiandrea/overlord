# 0007 Backend di esecuzione: capability, non nomi

## Contesto

Il core chiede a ogni backend solo `ExecutionBackend` (provision, exec, destroy…), ma il controller
aggirava la porta in cinque punti: `instanceof DockerExecutionBackend` per preparare e controllare
le immagini (`main.ts`), `backend === "docker"` per blueprint, toolchain e validazione della
configurazione (`routing-http.ts`, `spawn-check.ts`, `unified-work.ts`, UI), una regola scritta a mano
per abbinare workspace e backend, e un preflight specifico di Compose/DinD (`runtime-preflight.ts`).
I backend SSH-Docker saltavano già il controllo immagine perché la loro chiave non è `docker`; un
backend Kubernetes sarebbe stato un altro caso speciale.

## Decisione

1. **Capability al posto del nome.** `BackendCapabilities` guadagna `blueprint: "required" | "unsupported"`.
   Blueprint obbligatorio, toolchain rilevata e controllo immagine dipendono da essa, mai dalla chiave.
2. **Preparazione immagini come porta separata** `EnvironmentImages { check(blueprint, tools), prepare(blueprint, { refresh }) }`,
   registrata per chiave di backend accanto al backend. Non sta su `ExecutionBackend` perché la
   preparazione può non passare dal backend (registry, `crane` dal controller, immagini pre-costruite).
   Porta assente = il backend non ha il concetto di immagine. `provision` garantisce comunque
   l'immagine o fallisce in modo esplicito.
3. **`validateDefinition?(definition): string[]`** opzionale su `ExecutionBackend`: ogni backend
   valida le proprie chiavi di `configuration`.
4. **Abbinamento workspace↔backend dichiarato alla registrazione** (chiave backend → chiave provider
   di workspace), non come capability: è cablaggio, non proprietà del backend.
5. **`preflight?(signal): Promise<ReadinessCheck[]>`** opzionale su `ExecutionBackend`. All'avvio i
   problemi si registrano nel log senza fermare il controller; compaiono in "Verifica ambiente".
   Restano fatali solo gli errori che impediscono di costruire l'adapter.
6. `GET /backends` espone `{ key, capabilities, workspaceProvider }` alla UI.

## Conseguenze

- Le nuove porte si aggiungono in `execution-ports.ts`/`domain/execution.ts`; il modello di dominio
  (Work, Session, Execution) non cambia.
- `ReadinessCheck` (`{ id, label, status, detail, fix }`) passa nel dominio core; lo spawn-check lo riusa.
- `runtime-preflight.ts` si divide: la costruzione del trasporto DinD resta fatale, la prova del
  filesystem condiviso diventa il `preflight` del backend Docker.
- I backend SSH-Docker ottengono controllo immagine e toolchain come il Docker locale.
- La contract suite dei backend copre le porte opzionali con casi condizionali; il fake le implementa tutte.
