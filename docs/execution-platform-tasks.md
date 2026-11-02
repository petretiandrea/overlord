# Evoluzione della piattaforma di esecuzione

> Stato attuale: runtime di progetto usa Docker diretto da `image` o `dockerfile`; `@devcontainers/cli` rimossa. Recipe `devcontainer` storiche passano da traduzione interna limitata. Vedere [runtime Docker](docker-runtime.md). Checklist sotto conserva decisioni e criteri storici.

> Aggiornamento: workspace ora riusa una sessione agente attiva tra conversazione e task. Criteri T01/T02 che richiedono sessioni distinte sullo stesso checkout descrivono il modello precedente.

Checklist proposta. Obiettivo: separare checkout, ambiente di esecuzione e sessione agente; mantenere Dev Container per lavoro che richiede isolamento, senza imporlo a ogni interazione. ACP serve agenti compatibili; Codex può usare `app-server` quando servono controllo e sessioni interattive.

## Punto di partenza

- `Workspace` identifica un checkout Git, riusato per affinità di progetto e issue. `Task` conserva `threadId`; `Run` rappresenta un turno. `RuntimeRecord` è associato al workspace.
- `WorkspaceRunner` prepara il worktree, avvia `ExecutionEnvironment`, esegue `AgentRunner` e poi le verifiche. La recipe accetta oggi Codex e, operativamente, solo `devcontainer` o `devcontainer-default`.
- Un Run attivo al riavvio diventa `failed`; il container viene fermato. Il follow-up può riusare checkout e thread, ma il turno interrotto non viene recuperato automaticamente.
- Conversazioni usano Workspace Git persistente e sessione agente collegata. Runtime base monta checkout in sola lettura; handoff a task riusa checkout e registra sessione conversazionale come parent.

## Relazioni e invarianti

```mermaid
erDiagram
  PROJECT ||--o{ WORKSPACE : owns
  WORKSPACE ||--o{ TASK : contains
  WORKSPACE ||--o| RUNTIME : executes_in
  WORKSPACE o|--o{ AGENT_SESSION : hosts
  TASK o|--o| AGENT_SESSION : uses
  TASK ||--o{ RUN : requests
  AGENT_SESSION o|--o{ RUN : handles
```

- Workspace conserva checkout e branch; sospendere runtime non archivia checkout.
- Task sullo stesso Workspace conservano Agent Session e ID nativi distinti.
- Run usa una Agent Session. Conversazione senza workspace usa `conversation_key`.
- Stop turno conserva follow-up; annullamento Task blocca nuovi Run. Dopo crash, esito del turno resta non verificato e azioni non vengono ripetute automaticamente.

## Stato implementazione

Host read-only richiede ora opt-in operatore globale e allowlist `OVERLORD_HOST_READONLY_PROJECTS` per progetto. Questo limita il rollout ai repository fidati ma non isola il processo dal filesystem dell'utente host; T07 resta aperto.

Percorso conversazionale ora prepara Workspace Git persistente, registra runtime base ed eventi, collega sessione all'handoff e pulisce workspace senza task dopo retention. Smoke Docker/Codex con due turni reali ha conservato checkout, thread e lettura del repository. `OVERLORD_RUNTIME_MODE=remote` verifica TLS Docker e mount condivisi prima dell'avvio. Policy Dev Container rifiuta mount, privilegi e setup host dichiarati nella configurazione. Restano da validare deploy remoto reale, migrazione su database operativo e handoff Linear con servizio esterno; questi limiti impediscono di dichiarare piattaforma production ready.

Completati T01 e T02. In corso T03–T15: recipe `version: 2`, host in sola lettura con opt-in, ACP pilota, stop turno, API/UI sessioni e test Docker sono presenti. Permessi ACP `allow-once` richiedono ora opt-in operatore oltre alla recipe; dopo stop nuove richieste vengono negate. Login Codex e catalogo modelli risolvono lo shim PowerShell su Windows. Test provider ACP reale OpenCode 1.19.5: prompt, follow-up, stop, permesso negato, crash del trasporto, ripresa con `session/load` e chiamata MCP HTTP autenticata passano nel Dev Container con modello gratuito `opencode/beam-free`. Il lease MCP viene revocato a fine Run. OpenCode dichiara `opencode-login`, ma login interattivo non è stato verificato headlessly. `OVERLORD_ACP_PROJECTS` abilita ACP per ID progetto, con rollback rimuovendo ID; dopo opt-in `agent.version` e `agent.model` sono obbligatori. `codex-acp` 0.16.0 dichiara `chatgpt`, accetta `authenticate` con credenziale esistente e crea una sessione nativa; non completa prompt con account ChatGPT corrente perché il backend rifiuta modelli provati. Restano policy capacità e permessi completa, migrazione worktree Windows esistenti, recupero di processi persistenti e Codex app-server. Checklist sotto descrive criteri finali. Suite Windows precedente: 84 pass, 0 fail, 8 skip; cinque skip sono mock eseguibili POSIX. Docker live ACP simulato e Dev Container Codex: 3 pass. Git 2.28 richiede fallback `GIT_CONFIG_PARAMETERS` per riscrivere URL SSH GitHub. La privacy dei file su Windows richiede verifica ACL specifica: `stat.mode` non la misura.

## Modello e persistenza

- [x] **T01 — Fissare identità e ciclo di vita.** Definire `Workspace` (checkout e branch), `Runtime` (ambiente associato al workspace), `AgentSession` (provider, contesto, stato e ID nativo), `Run` (un turno) e `Task` (richiesta proveniente da qualsiasi adapter). Specificare cardinalità, proprietà, stati e transizioni; più task possono usare stesso workspace senza condividere automaticamente stessa sessione. **Completato quando:** diagramma e invarianti coprono riuso, cancellazione, archivio e cambio provider.
- [x] **T02 — Persistire sessioni agente separatamente dai Task.** Aggiungere tabella `agent_sessions` con ID interno, workspace opzionale, provider, runtime, ID sessione nativo, stato e timestamp; collegare Run e Task alla sessione corretta. Migrare `tasks.thread_id` e `conversation_sessions.thread_id` senza perdere follow-up esistenti; mantenere lettura compatibile durante migrazione. **Completato quando:** DB vecchio si apre, follow-up riprende thread corretto e due task sullo stesso checkout possono avere sessioni distinte.
- [ ] **T03 — Rendere runtime risorsa indipendente.** Formalizzare identità, capacità, stato e operazioni `start`, `inspect`, `suspend`, `stop`, `dispose` del runtime per workspace; distinguere arresto del processo agente, sospensione dell'ambiente e rimozione del checkout. Spostare policy di retention fuori dai dettagli Dev Container. **Completato quando:** cambio stato runtime non archivia workspace né cancella identità sessione.

## Scelta dell'ambiente

- [ ] **T04 — Definire policy di placement esplicita.** Selezionare ambiente in base a progetto, recipe e capacità richiesta dal Run: conversazione, lettura repository, modifica, test, strumenti e pubblicazione. Preferenza iniziale: Dev Container per codice e comandi di progetto; runtime host solo per attività consentite da policy e con isolamento verificabile. Nessun passaggio automatico da container fallito a host. **Completato quando:** ogni Run registra scelta e motivo; configurazione non valida produce errore visibile, senza ampliare privilegi.
- [ ] **T05 — Estendere schema recipe senza rompere `version: 1`.** Introdurre versione nuova con ambienti e capacità dichiarati, policy permessi, agente e limiti; offrire migrazione o traduzione esplicita della recipe esistente. Conservare Dev Container come default dei task di coding finché policy nuove non sono configurate. **Completato quando:** ricette vecchie producono stesso comportamento; nuova recipe può scegliere ambiente supportato; configurazioni sconosciute falliscono prima dell'avvio.
- [ ] **T06 — Portare conversazioni nello stesso modello.** Riutilizzare workspace esistente quando autorizzato; altrimenti usare checkout effimero. Registrare sessione, runtime e turni con chiave opaca indipendente da Linear. Richiesta di workspace resta decisione dell'agente, con provisioning deciso dall'adapter. **Completato quando:** menzione di progetto può leggere repository senza creare container e richiesta di lavoro passa al normale percorso Task/Workspace.
- [ ] **T07 — Rendere sicuro il runtime host opzionale.** Definire accesso a filesystem, rete, processi e credenziali; limitare mount e variabili d'ambiente; prevedere worker isolato per repository non fidati. Sandbox `read-only` di Codex e prompt non costituiscono da soli confine di sicurezza. **Completato quando:** policy impedisce esecuzione host per attività non autorizzate e test dimostra che credenziali di controllo non arrivano all'agente.

## Controllo agenti

- [ ] **T08 — Definire protocollo interno della sessione.** Interfaccia comune per avvio/ripresa, prompt, stream di eventi, cancel, chiusura, capacità, modello, permessi e MCP. Separare ID Overlord da ID nativo; mantenere `AgentRunner` esistente come adapter di compatibilità per Run delimitati. **Completato quando:** Coordinator usa eventi normalizzati senza conoscere `codex exec`, ACP o app-server.
- [ ] **T09 — Implementare adapter ACP con un provider pilota.** Processo ACP su stdio, handshake, autenticazione, `session/new`/`session/load`, `session/prompt`, notifiche, `session/cancel`, teardown, limiti e timeout. Tradurre MCP e permessi solo se capacità dichiarate dal server; rifiutare richieste non gestibili. **Completato quando:** provider pilota passa test di avvio, follow-up, stop, crash, permessi e riavvio su runtime scelto.
- [ ] **T10 — Valutare e integrare `codex app-server`.** Usare `thread/start`/`thread/resume`, `turn/start`, eventi e `turn/interrupt` se servono steering, approvazioni o turni persistenti. Conservare `codex exec` per job non interattivi finché nuova via supera stessi scenari. **Completato quando:** follow-up, stop, modello, MCP, output e gestione credenziali hanno equivalenza dimostrata nel Dev Container e nei runtime ammessi.
- [ ] **T11 — Centralizzare permessi e strumenti.** Una policy Overlord decide richieste agente, accesso MCP, scope credenziali e durata dei lease; adapter traduce policy nelle opzioni del provider. Registrare richiesta e decisione negli eventi senza esporre segreti. **Completato quando:** permesso negato interrompe operazione corretta e stop revoca token e strumenti temporanei.

## Recupero, superfici e rilascio

- [ ] **T12 — Definire recupero dopo crash.** Al riavvio ispezionare checkout, runtime e processo/sessione nativa separatamente. Marcare turno come interrotto quando esito non è verificabile; consentire ripresa guidata senza eseguire due volte azioni irreversibili. Non dichiarare completato un Run solo perché processo termina. **Completato quando:** test con riavvio durante provisioning, prompt, verifica e cleanup produce stati coerenti e nessun doppio Run.
- [ ] **T13 — Esporre stato e controllo.** API/UI mostrano workspace, runtime, sessione, Run, provider e motivo placement; espongono stop del turno separato da arresto runtime e archivio workspace. Adapter Linear continua a tradurre eventi in activity senza introdurre tipi Linear nel core. **Completato quando:** operatore distingue turno fermo, agente disconnesso, container sospeso e checkout conservato.
- [ ] **T14 — Migrare per fasi.** Prima schema e interfacce con adapter Codex/Dev Container correnti; poi policy e runtime conversazionale; quindi ACP pilota; infine app-server Codex se necessario. Abilitare per progetto/recipe, mantenere rollback di configurazione e non rimuovere vecchi campi finché migrazione non è verificata. **Completato quando:** progetti esistenti continuano i follow-up, percorso nuovo è attivabile isolatamente e rollback non perde checkout o riferimenti alle sessioni.
- [ ] **T15 — Verificare scenari di integrazione.** Coprire stessa issue con più Agent Session, più task sullo stesso workspace, stop durante prompt, crash, sessione nativa scaduta, cambio runtime, configurazione invalida, credenziali scadute e cleanup. Eseguire test Docker live per lifecycle Dev Container e test protocollo contro provider ACP reale prima di abilitarlo per default. **Completato quando:** scenari passano su piattaforme supportate e limiti residui sono documentati.

## Decisioni iniziali

- `Workspace` rimane unità Git persistente; ambiente e agente sono risorse collegate, non sinonimi.
- Dev Container rimane scelta predefinita per task di coding durante migrazione. Host non diventa fallback implicito.
- ACP è opzione per agenti compatibili. Codex non viene forzato attraverso `codex-acp`: `codex app-server` resta candidato per controllo interattivo.
- Routing webhook Linear e API task rimangono adapter; scelta runtime e sessione appartengono al core.
