# Overlord: orchestratore indipendente per agenti di sviluppo

> Documento di progettazione iniziale. Modello corrente `Workspace → Runtime → AgentSession`, conversazioni e lifecycle: [guida architettura](guida/architettura.md).

## Obiettivo

Overlord riceve un task, sceglie un progetto configurato, prepara un workspace isolato, avvia l'ambiente Docker del progetto ed esegue un agente al suo interno. Espone stato, eventi, risultati e comandi di controllo. Linear è primo ingresso operativo; CLI, API HTTP e altri trigger potranno usare lo stesso core.

Linear è integrazione principale nella prima versione. Nessun modello o modulo del core richiede issue, webhook, OAuth o `AgentSession`.

## Modello

| Concetto | Responsabilità |
| --- | --- |
| Project | Repository e branch base registrati in Overlord, più policy amministrativa. |
| Recipe | `overlord.yaml` del repository: ambiente Docker, agente, verifiche e limiti richiesti. Snapshot per Task. |
| Task | Richiesta persistente per un Project; testo, contesto e istruzioni successive. |
| Run | Un'esecuzione del Task; stato, log, eventi, risultato, errori. |
| Workspace | Worktree, branch e runtime dedicati al Task; recuperabili per follow-up. |

Il [contratto `overlord.yaml`](recipe-v1.md) seleziona ambiente e agente. `devcontainer.json` nel repository definisce strumenti e dipendenze. Configurazione amministrativa seleziona repository, concorrenza, segreti ammessi e pubblicazione PR.

## Interfaccia del core

```text
submitTask(projectId, prompt, idempotencyKey?) -> taskId
addInstruction(taskId, prompt, idempotencyKey?) -> runId
cancelTask(taskId)
getTask(taskId) -> stato, run, risultati
getEvents(taskId, after?) -> eventi ordinati
```

Un adapter traduce input esterno in questi comandi. Un adapter di uscita consuma eventi e li presenta nel proprio sistema. `projectId` deve riferirsi a un Project già autorizzato: testo non fidato del task non sceglie repository, immagine o segreti.

```mermaid
flowchart LR
  HTTP[API HTTP] --> C
  LINEAR[Adapter Linear] --> C
  OTHER[Altri trigger] --> C
  C --> DB[(Task, run, eventi)]
  C --> WM[Workspace manager]
  WM --> DC[Container per task]
  DC --> AG[Agente e test]
  C --> EV[Eventi e risultati]
  EV --> HTTP
  EV --> LINEAR
```

## Ciclo di vita

1. Adapter o utente invia task con Project esplicito. Core registra richiesta e restituisce `taskId` subito.
2. Scheduler deduplica, applica concorrenza per Project e crea Run.
3. Workspace manager prepara worktree Git isolato e avvia ambiente Docker della recipe. Se setup fallisce, registra errore e stato runtime; un follow-up ripulisce risorse incomplete prima del nuovo tentativo.
4. Runner esegue agente e verifiche nel container; eventi e log persistono fuori dal container.
5. Run termina con risultato, artefatti e URL opzionali, per esempio pull request. Adapter presenta risultato nel canale d'origine.
6. Istruzione successiva crea nuovo Run sul Task; cancellazione ferma processo e blocca nuove modifiche.

Un Task ha al massimo un Run attivo. Workspace ha identità persistente distinta dal Task, ref iniziale, branch iniziale, path e stato. Ogni follow-up riusa stesso Workspace. Dopo riavvio, Run interrotto diventa `failed` e container viene fermato. Overlord verifica runtime conservati all'avvio e ogni minuto: container assente o fermo diventa `stopped`; Docker non raggiungibile diventa `unverified`. Follow-up riavvia container assente o fermo dalla recipe salvata. Cancellazione ferma subito container; se Docker non risponde, Overlord riprova ogni minuto. Worktree resta fino a scadenza retention; cleanup conserva branch Git per revisione.

## Moduli e seam

- `ProjectCatalog`: carica Project e Recipe, valida policy e risolve configurazione immutabile per ogni Run.
- `RunCoordinator`: stato persistente, coda, deduplica, retry, timeout e cancellazione.
- `WorkspaceManager`: `prepare(workspace, project)`, `execute(workspace, command)`, `dispose(workspace)`; nasconde repository condiviso, worktree e container.
- `ExecutionEnvironment`: interfaccia di avvio, esecuzione comandi e arresto. Package `packages/devcontainer/` implementa Dev Container CLI, ripresa e cleanup Docker; `src/main.ts` lo collega al runner.
- `AgentRunner`: `run(task, workspace, input, signal)` → eventi strutturati e risultato. Primo adapter: un CLI agente.
- `TaskEventStream`: pubblica eventi stabili, indipendenti dal formato di Linear o altri trigger.

Package npm workspace: `core` definisce interfacce e stato; `codex`, `devcontainer`, `github` e `linear` dipendono da `core`; app in `src/` compone package e HTTP. Core non importa adapter. Nuovo agente implementa `AgentRunner`; nuovo ambiente implementa `ExecutionEnvironment`. L'agente nel container gestisce commit, push e PR. L'adapter GitHub fornisce token temporanei limitati al repository; l'host li rinnova durante il run. `git` e `gh` nel container leggono il token corrente a ogni comando.

Introdurre adapter multipli quando esistono implementazioni reali. Prima versione: un Git provider, un host Docker, un agente.

## Configurazione amministrativa

Project e mapping Linear si registrano da `/setup` e persistono in SQLite.

Recipe effettiva vive nel repo: [specifica v1](recipe-v1.md) ed [esempio YAML](examples/overlord.yaml). Mapping Linear punta da team o progetto Linear a ID Project Overlord. API HTTP accetta stesso `projectId`; entrambi invocano `submitTask`.

## Prima integrazione: Linear

Adapter Linear gestisce OAuth, webhook, firma, retry e mapping `AgentSession ↔ taskId`. Passa testo issue al resolver repository indipendente da Linear, che interpreta `repo: ...` e confronta progetti registrati e catalogo GitHub App. Match GitHub nuovo crea Project persistente prima del task. Routing usa associazione persistita, indicazione `repo:`, tag legacy `[repo=ID]`, label `repo:ID`, mapping progetto/team, poi progetto unico senza mapping o scelta con `elicitation` e segnale `select`. La scelta resta nel database Linear, indicizzata da organizzazione e issue; selezione pendente resta indicizzata da sessione anche dopo restart. Traduce `created` in `submitTask`, `prompted` in scelta o `addInstruction`, `stop` in `cancelTask`. Traduce eventi core in attività e URL Linear.

Adapter legge attachment GitHub PR dell'issue e include URL nel prompt iniziale e nei follow-up. Agente usa PR e branch collegati, verifica risultato con `gh` nel Dev Container e riporta URL finale. Overlord inoltra URL a Linear come artefatto; host non cerca né verifica PR su GitHub.

Vincoli specifici Linear restano nell'adapter: webhook HTTP 200 entro 5 secondi; per `created`, attività o URL entro 10 secondi. [Dettagli API](linear-agent-research.md).

## Invarianti operative

- Project e Recipe controllano repository, container e segreti. Input esterno non li sovrascrive.
- Workspace isolato per Task. Agente e test girano nel container. `devcontainer.json` di repository registrato è configurazione attendibile e va revisionata da admin.
- Eventi, run e log persistono fuori dal container. Idempotency key impedisce run duplicati.
- Follow-up riusa container esistente. Se avvio precedente è fallito, ripulisce container incompleto e riprova recipe salvata; container registrato ma mancante produce errore esplicito.
- Retention elimina container e worktree dopo periodo definito. Branch Git, risultati e PR restano revisionabili.

## MVP consigliato

1. Core con Project, Recipe, Task, Run, stato persistente e comandi `submit/addInstruction/cancel/get`.
2. Adapter Linear come primo ingresso: delega issue, follow-up, stop e pubblicazione attività. Un'organizzazione Linear, un progetto, un repository.
3. Worktree per Workspace da repository Git condiviso; `devcontainer up` e `devcontainer exec` tramite [Dev Container CLI](https://github.com/devcontainers/cli). Codex CLI nel container, un host Docker. Cleanup tramite Docker: CLI indica `stop`/`down` come non implementati.
4. Eventi strutturati, timeout, cancellazione, recupero dopo crash, branch e PR.
5. API HTTP come secondo ingresso per verificare riuso del core; poi altri canali e più progetti.

## Riferimenti e decisione build vs reuse

[Confronto Cyrus, Merlin e Orca](comparable-agents.md). Cyrus è riferimento forte per adapter Linear; Orca per recipe e workspace; Merlin per continuità del task su runtime. Nessuno definisce confine del core di Overlord.

Uno spike su Cyrus può mostrare come riusare parti dell'integrazione Linear. Forkare Cyrus come **core** rischia di ereditare modelli legati a Linear: decidere dopo aver verificato separazione effettiva di workspace e runner. Licenza root Apache-2.0 e metadata `package.json` MIT discordano; verificare prima di distribuire codice derivato.

## Decisioni aperte

1. Host iniziale: macchina locale sempre accesa o server Linux?
2. Host e progetto pilota devono offrire Docker e recipe `overlord.yaml`; Codex CLI è primo runner.
3. Git provider iniziale e policy: commit, push e PR automatici?
4. Retention iniziale del container per follow-up: 48 ore nell'esempio.
5. Secondo trigger dopo Linear: CLI locale, API HTTP o altro?

## Fonti

- [Dev Container specification](https://containers.dev/implementors/spec/)
- [Dev Container CLI](https://github.com/devcontainers/cli#readme)
- [Ricerca Agent API Linear](linear-agent-research.md)
