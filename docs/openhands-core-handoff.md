# Handoff: OpenHands come core di esecuzione agente

## Obiettivo

Integrare OpenHands Agent Server/SDK come proprietario di conversazione agente, tool, eventi persistiti, workspace e container di esecuzione. Overlord resta control plane: ingressi Linear/API, routing, deduplicazione, policy, autorizzazioni, coda, stato Task/Run, audit applicativo, outbox Linear e GitHub App. Evitare due sistemi che creano o distruggono lo stesso checkout/container.

Sviluppare il flusso end-to-end; non fermarsi a una valutazione o a un adapter che usa ancora `DockerEnvironment`/`WorkspaceRunner` per il runtime OpenHands.

## Punto di partenza

- Branch base: `origin/main` al commit `611a61d`.
- [Valutazione SDK](openhands-sdk-evaluation.md): ricerca 21 ottobre 2026, versione esaminata `1.57.0`. Ricontrollare API e release corrente prima di fissare versione e client; documentare differenze.
- [Architettura corrente](guida/architettura.md): `WorkRequest → Task/Workspace/Run`; una sessione agente attiva per workspace; turni sullo stesso workspace serializzati, inclusa conversazione prima dell'handoff a issue.
- Code path: `packages/core/src/{coordinator,conversation,runner,store}.ts`, `packages/docker/src/runtime.ts`, `packages/codex/src/agent.ts`, `packages/acp/src/agent.ts`, `src/main.ts`, `src/server.ts`, `packages/linear/src/adapter.ts`.

## Confine proposto

1. Overlord sceglie progetto e policy, crea Task/Run e identifica workspace logico tramite `workspaceId` e affinity key. OpenHands crea/riattacca conversazione e ambiente fisico. Persistire mapping stabile `workspaceId ↔ conversation_id` e riferimento runtime; la creazione ripetuta deve essere idempotente.
2. In modalità OpenHands, non creare worktree/container con `WorkspaceRunner` o `DockerEnvironment`. OpenHands gestisce checkout, branch, immagine/container, setup e teardown oppure un adapter esplicito traduce recipe Overlord. Se API OpenHands non copre requisito, implementare integrazione documentata senza riprendere ownership concorrente del lifecycle.
3. Convertire `overlord.yaml` (`image`/`dockerfile`, `setupScript`, `teardownScript`, checks, timeout, retention) in configurazione effettiva OpenHands o rifiutare recipe incompatibile con errore chiaro. Non dichiarare supporto nominale senza prova reale. Nessun fallback silenzioso a host o runtime precedente.
4. Un workspace logico = una sessione agente attiva. Menzione Linear → conversazione di lettura → handoff a issue conserva contesto e checkout. Eventuali limiti OpenHands sul cambio ambiente o sul riuso della sessione vanno risolti nel codice e descritti; non creare una seconda sessione senza esplicita decisione nel contratto.
5. Collegare prompt/follow-up, stream eventi con cursor/replay, stop/interrupt, restart/reattach, errori e cleanup alla state machine Overlord. `agent.action` deve restare sintetico: non persistere comandi, output o token in record UI. Mantenere deduplicazione e serializzazione anche tra turni conversazionali e Run task.
6. Credenziali modello, GitHub e Linear: concedere solo scope e durata necessari; Agent Server su rete privata con autenticazione. Overlord resta gate di autorizzazione. Definire persistenza, backup, retention e segreto di cifratura OpenHands; non esporre API Agent Server direttamente alla UI.
7. Mantenere backend attuale configurabile finché test di compatibilità OpenHands non passano. La selezione runtime deve essere esplicita a livello operatore/progetto, con telemetria del provider effettivo. Nessuna sostituzione implicita per recipe esistenti.

## Piano di esecuzione

1. Verificare API OpenHands con versione pinata tramite sorgenti primarie o clone; stabilire contratto per workspace/container, conversation id, eventi, stop e resume. Aggiornare questa nota con scelte e limiti verificati.
2. Aggiungere adapter OpenHands e configurazione di rollout. Tenere core e adapter Linear indipendenti dal payload OpenHands. Separare mapping persistente da token/segreti.
3. Integrare lifecycle workspace OpenHands nel coordinator e conversazioni, con idempotenza e serializzazione. Preservare percorso Codex/ACP esistente come backend selezionabile.
4. Collegare stream eventi, azioni UI, Linear activity, stop/retry e cleanup. Documentare stato effettivo e limiti delle recipe.
5. Eseguire test di contratto con fake server per create/resume/event replay/interrupt/failure, poi test reale Docker con issue simulata, handoff, follow-up, restart e cleanup. Test reale opzionale in CI, comando riproducibile per operatore.

## Criteri di accettazione

- `WorkRequest` API e webhook Linear aprono stesso percorso core; delivery duplicata non crea seconda conversazione/container.
- Comment mention e issue handoff conservano workspace e contesto; due turni sullo stesso workspace non si sovrappongono.
- Ambiente progetto usa Dockerfile/immagine e script recipe solo dentro confine isolato; setup/teardown eseguiti una volta per lifecycle previsto.
- Follow-up dopo restart riprende sessione o restituisce errore recuperabile senza perdita di Task/Run/eventi.
- Stop Linear interrompe agente e registra stato coerente; cleanup non elimina checkout di task ancora attivi.
- UI/Linear mostrano azioni filtrate, stato runtime, provider e errori; segreti e output grezzi non compaiono nell'audit sintetico.
- Build, lint e test esistenti passano; test specifici OpenHands coprono mapping, retry, stream, stop, provider switch e cleanup.

## Decisioni da prendere durante sviluppo

- Supporto effettivo OpenHands per workspace persistente condiviso tra conversazione e task, branch/worktree e immagini personalizzate. Verificare con test reale; non assumere equivalenza con Dev Container.
- Strategia per runner Codex/ACP: OpenHands agent loop potrebbe non controllare quegli agenti nativamente. Dichiarare capability effettive per backend e bloccare selezioni incompatibili.
- Client TypeScript OpenHands indicato alpha nella valutazione precedente: pin esatto, test contrattuali; usare REST/WebSocket direttamente se client non garantisce contratto sufficiente.

## Consegna worker

Implementare e verificare sul branch Orca. Aggiornare doc con risultati reali, file modificati, test eseguiti e limiti. Non sostituire il lavoro con sola proposta; continuare fino a vertical slice funzionante e poi estendere verso criteri sopra. Nessun push richiesto per questo handoff.

## Stato implementato (2 novembre 2026)

Backend opt-in per progetto: `OVERLORD_OPENHANDS_PROJECTS` è un JSON con chiavi project ID e valori `{ "sourcePath": "/percorso/git/sul/server", "agentProfileId": "UUID" }`. Impostare anche `OVERLORD_OPENHANDS_URL` e `OVERLORD_OPENHANDS_API_KEY`. Lasciare la variabile progetti assente per il backend precedente. `sourcePath` deve esistere come repository Git sul server; deve essere accessibile al servizio OpenHands. L'Agent Server crea il worktree della conversazione e il runtime Docker. Distribuire il server solo su rete privata, con `SESSION_API_KEY`, volume persistente per conversazioni/worktree e `OH_SECRET_KEY` stabile e salvata in backup. Profilo agente e credenziali modello si configurano sul server, non nel database Overlord.

Il runner usa `conversation_id = workspaceId`, deterministico; una create ripetuta fa GET e riattacca. Il server riceve `conversation_runtime: docker`, `worktree: true`, base `ref` sul branch progetto e prefisso `overlord/`. Overlord salva `openhands:<conversation_id>` come path logico, il native ID nella sessione agente e `openhands` come provider runtime. Conversazioni Linear e task condividono lo stesso workspace e native ID dopo handoff; la serializzazione esistente del database resta il gate. `POST /events` avvia follow-up, `GET /events/search` legge eventi persistiti, `/interrupt` ferma il turno e `DELETE /conversations/{id}` elimina risorse dopo retention. Eventi audit OpenHands contengono solo tipo/ID; `agent.action` è generico e non salva comandi, output o token.

Contratto verificato su sorgenti primarie tag `v1.57.0` (`9cb22f553b6cf0de2475563916eead4089b8a6c0`): `StartConversationRequest` accetta `conversation_id`, `workspace`, `worktree`, `conversation_runtime`, `agent_profile_id`; `SendMessageRequest` accetta `role`, `content`, `run`; `MessageEvent` espone risposta in `llm_message.content`. Il client TypeScript della stessa release resta alpha; adapter usa REST senza dipendenza npm OpenHands. La valutazione precedente proponeva checkout Overlord; il codice ora delega il worktree a OpenHands.

Limiti verificati e blocchi intenzionali:

- Gli strumenti agent-visible per richiedere/creare/collegare runtime appartengono all'implementazione Docker separata su `main`; questo backend OpenHands non li duplica e non dipende da essi.
- `v1.57.0` richiede repository sorgente già presente sul server per creare worktree. OpenHands possiede il worktree attivo; provisioning del repository sorgente resta compito operatore. Overlord non clona né avvia `DockerEnvironment` per progetti opt-in.
- La request container espone memoria, CPU e browser, non immagine/Dockerfile o script setup/teardown per conversazione. L'adapter rifiuta qualsiasi `overlord.yaml` prima di creare conversazione. Sono ammessi solo progetti senza recipe, con immagine e policy impostate sul server. Checks, branch personalizzato e selezione modello per richiesta sono rifiutati. Non esiste fallback automatico al backend main.
- Polling REST rilegge pagine eventi e deduplica ID nel turno corrente; cursor persistente/WebSocket e replay degli eventi tra crash Overlord non sono ancora implementati. Stato Task/Run resta durevole; follow-up riattacca alla conversazione. `429` dopo salvataggio messaggio e risposta persa alla POST richiedono riconciliazione prima di un retry automatico.
- Stop usa interrupt; la resource OpenHands resta finché retention non chiama DELETE. `runtime.stopped` in Overlord indica turno fermo, non container distrutto. La conversazione di lettura usa prompt di sola lettura e risposta JSON; il profilo agente deve applicare policy tool adeguata sul server.
- Eventi sintetici non espongono payload grezzi. La UI riceve provider e azioni sintetiche. Nessun accesso UI diretto al server.
File: `packages/core/src/openhands.ts`, router e coordinatori core, `src/main.ts`, `test/openhands.test.ts`. Verifiche: `npm test` (111 pass, 13 skip), `npm run lint` (pass). Test contrattuali fake server coprono create idempotente, reattach, follow-up, eventi filtrati, interrupt, delete e rifiuto recipe. Immagine `ghcr.io/openhands/agent-server:1.57.0-python` pull si è chiuso con `unexpected EOF`; test live resta non eseguito. Serve profilo agente con credenziali modello e source Git sul server per provare issue completa, restart e cleanup end-to-end.
