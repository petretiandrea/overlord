# Motore unico v2

Riferimento: [overlord-design-v2.md](../../overlord-design-v2.md).
Avvii manuali e Linear attraversano stesso core, database, scheduler e adapter Codex.

## Flusso

1. API amministrativa oppure webhook Linear autenticato registra ingresso durevole.
2. Adapter converte evento in TriggerEvent. Core seleziona Binding deterministico.
3. Binding fissa agente, workspace, ambiente e policy nel Work.
4. ExecutionScheduler serializza input per Work; esecuzioni di lavori diversi rispettano limite globale.
5. WorkspaceManager prepara file, ExecutionBackend prepara compute, AgentRuntime esegue Codex.
6. Agente usa tool per PR e aggiornamenti Linear; stesso motore registra ricevute durevoli. Outbox consegna riepilogo finale alla sorgente secondo policy.

Work identifica risorsa esterna stabile: organizzazione/integrazione + issue, oppure thread di commenti progetto.
Nuove Agent Session della stessa issue continuano stesso Work. Avvio manuale crea risorsa manuale.
Nuova Agent Session esplicita riapre Work completato o annullato, mantenendo file e snapshot.
Un nuovo messaggio nella stessa conversazione riprende Work chiuso, interrotto o in errore, mantenendo file e contesto. Non serve creare una nuova sessione Linear. Consegne precedenti alla chiusura e webhook duplicati non riavviano lavoro. Dopo errore, richiesta rimasta pendente e nuove istruzioni vengono elaborate insieme in un turno.

Durante esecuzione, messaggi pubblici intermedi compaiono nella conversazione Work e come aggiornamenti Linear; risposta finale viene inviata una sola volta. UI mostra ultima attività effettiva e stato strumenti, senza esporre ragionamento interno o argomenti degli strumenti.
Sessioni Linear instradate ricevono link **Apri Overlord** verso `/app/dashboard?work=<id>` sul dominio pubblico configurato per integrazione Linear. Link apre Work corretto con autenticazione abituale della console; nessun token viene incluso nell'URL. Eventuali altri link della sessione sono conservati. Errori temporanei nel collegamento vengono ritentati dall'inbox durevole senza duplicare input o avviare nuovi turni. Anche sessioni già esistenti ricevono link al successivo messaggio.
Richieste senza regola ricevono errore esplicito, senza restare in Starting agent.
Follow-up mantiene snapshot iniziale. Modificare regola o agente vale per nuovi lavori.

## Console

- **Lavori**: avvio da obiettivo, agente e ambiente; pagina unica con conversazione, piano aggiornabile, verifiche e risultati confermati. Link diretto tramite `?work=<id>`.
- **Agenti**: unico catalogo di nomi, istruzioni e modello. Agente non possiede repository.
- **Regole**: unico editor per avvii Linear. Seleziona ingresso, evento, ambito, agente, file, ambiente, risultato e lifecycle.
- **Repository**: catalogo accessibile tramite GitHub App, senza registrazione obbligatoria.
- **Workspace**: spazio file per Work e definizioni storage, distinti da repository e ambienti temporanei.
- **Regole → Ambienti**: definizioni per nuovi lavori, compute attivo, arresto e riconciliazione.
- **Connessioni**: login Codex, credenziale Claude Code, GitHub App, app e installazioni Linear.

## Routing

Binding appartiene a ingresso configurato. Match può limitare progetto, team e attributo trigger:
`linear.issue` oppure `linear.project-comment`.
Progetto prevale su team, poi regola senza ambito; a parità prevale priorità maggiore.
Parità completa blocca avvio. Routing sceglie storage, senza imporre repository.
Agente cerca repository nel catalogo GitHub e richiede checkout esplicito; nomi ambigui richiedono chiarimento.
Richieste senza regola compaiono in Regole Linear; dopo correzione amministratore può rielaborarle.
Rielaborazione non avviene automaticamente.

## Persistenza e ripresa

SQLite conserva inbox, Work, input FIFO, sessioni, execution, lease, outbox e snapshot istruzioni.
Identità agente coincide con catalogo Agenti; versioni immutabili in SQLite mantengono lavori precedenti.
Handle nativo Codex viene riusato quando valido; altrimenti contesto viene ricostruito dagli input e risultati.
Lease scaduto dopo invocazione incerta richiede revisione; modello non viene richiamato alla cieca.
Fallimento definitivo o timeout accoda notifica di errore alla sorgente quando risposta è abilitata.
Tentativi intermedi non notificano ripetutamente; evento e ricevuta vengono registrati in modo durevole.
Su Agent Session Linear viene pubblicata attività `error`, con causa e istruzione per riprendere.
Interruzione esplicita dell'utente non viene presentata come errore operativo.

File restano in `v2-workspaces/<hash>`, archivi in `v2-archives/<hash>`.
WorkspaceDefinition contiene solo ID, versione, isolamento e provider storage.
Work possiede zero, uno o più checkout sotto `repos/<nome>-<id>`, ciascuno con branch dedicato.
Agente e workspace non hanno vincolo uno-a-uno con repository.
Archivio/ripristino conserva anche modifiche non committate; controlli rifiutano symlink e identità incongruenti.

Lifecycle ambiente:

- `per_execution`: nuovo compute per turno, file conservati.
- `per_work`: riuso entro timeout e durata massima.
- `persistent`: riserva esplicita per Work e responsabile, massimo 30 giorni.

## Compose

Avvio supportato: [Docker Compose](../compose.md).
Seed viene copiato solo al primo avvio. Configurazione attiva: /overlord/data/orchestration.json.
Agente generale, cartella vuota e ambiente Codex costituiscono configurazione iniziale.
Cataloghi e regole si creano dalla console; nessun dato viene importato.
execution.db conserva stato core; state.db conserva OAuth e inbox Linear.

## API amministrative

Tutte richiedono Bearer token.

| Endpoint                                  | Uso                                          |
| ----------------------------------------- | -------------------------------------------- |
| GET /engine/status                        | Motore, stato esecuzioni e conteggi          |
| GET, POST /work                           | Elenco e avvio manuale                       |
| GET /work/:id                             | Input, sessione, esecuzioni, outbox, risorse |
| POST /work/:id/turns                      | Input successivo                             |
| POST /orchestration/works/:id/retry       | Nuovo tentativo                              |
| POST /orchestration/works/:id/close       | Chiusura                                     |
| POST /orchestration/works/:id/cancel      | Cancellazione durevole                       |
| GET /orchestration/configuration          | Cataloghi e revisione                        |
| PUT, DELETE /orchestration/bindings/:id   | Uniche regole operative                      |
| PUT, DELETE /definitions/workspaces/:id   | Definizioni storage                          |
| GET /repositories                         | Catalogo GitHub App                          |
| GET /work/:id/repositories                | Checkout del Work                            |
| PUT, DELETE /definitions/environments/:id | Definizioni ambiente                         |
| GET /routing/unassigned                   | Ingressi senza regola e senza Work           |
| POST /routing/events/:id/retry            | Rielaborazione amministrativa                |

Avvio manuale richiede `prompt`, `agentId`, `environmentId`.
`workspaceId` facoltativo: se omesso, viene selezionato primo storage compatibile col backend.
`repositoryHints`: riferimenti facoltativi per guidare ricerca; non clonano automaticamente.
Nessun selettore di consegna: obiettivo deriva dalla richiesta. PR vengono create esplicitamente tramite tool, mai dal solo push.
`idempotencyKey` deduplica creazione; riuso con parametri diversi restituisce conflitto.
Editor definizioni/regole richiedono `expectedRevision`; modifiche concorrenti restituiscono 409.
Permessi, registrazioni backend e runtime richiedono restart.

OAuth Linear e credenziali installazioni restano gestiti dall'app esistente.
Outbox OAuth usa ledger: scrittura incerta non viene duplicata automaticamente.

## GitHub App e strumenti repository

Runtime riceve endpoint MCP `/execution-tools` con token temporaneo limitato a esecuzione attiva.
Strumenti: `list_repositories`, `list_checkouts`, `checkout_repository`; la pubblicazione è `git push` nativo, verificato da `create_pull_request`.
Agente riceve inoltre `create_pull_request`. Per Work Linear, server MCP ufficiale `linear`
viene collegato automaticamente attraverso proxy `/execution-linear`, con token temporaneo
revocato a fine esecuzione. Overlord autentica richieste verso `https://mcp.linear.app/mcp`
con token OAuth della App per organizzazione sorgente, rinnovandolo quando necessario.
Nessun login personale aggiuntivo; credenziali App restano nel server.
Agente può cercare, creare e aggiornare issue, progetti e commenti usando catalogo ufficiale,
entro permessi e organizzazione della App. Non è vincolato alla sola issue di partenza.
`linear.read` abilita collegamento; scritture richiedono `linear.write` e azione `linear.mcp`.
In assenza dei permessi di scrittura, proxy usa endpoint ufficiale `/mcp/readonly`.
Creazione PR restituisce URL GitHub confermato e collega PR all'issue Linear corrente.
PR e consegne automatiche usano controlli, publisher e ricevute durevoli Overlord.
Operazioni MCP Linear vanno direttamente al provider durante turno, anche con un solo slot runtime.
Proxy non ripete scritture su errore; agente verifica stato provider prima di riprovare e restituisce URL confermato.
Regole definiscono ingresso, agente e ambiente; istruzioni guidano esecuzione e risultati.
`get_work_progress`, `update_work_plan`, `record_verification` conservano piano e verifiche nel Work.
Controlli registrati riportano comando, esito (`passed`, `failed`, `not_run`) ed evidenza descrittiva.
Pagina Work mostra dati registrati, senza dedurre test superati da semplice completamento del turno.
Controlli precedenti a questi strumenti rimangono leggibili nella conversazione, senza generare verifiche fittizie.
Permessi globali `allowedActions` e `allowedCredentials` rimangono vincolanti.
Git gira dentro compute. `github.cli`, `github.write` e `repository.write` abilitano autenticazione
nativa di `gh` e Git HTTPS con token temporanei della GitHub App, limitati a repository collegati al Work.
Helper richiede credenziali a `/execution-github-credentials` durante esecuzione attiva; nessun token
installazione viene salvato su disco. Dentro checkout si usano normali `git push` e `gh pr create`;
fuori checkout impostare `GH_REPO=owner/repository`. Supportati più repository nello stesso Work.
Autorizzazione riguarda repository selezionato tra quelli accessibili alla App, anche se preparazione
del checkout non è ancora completata: un clone fallito non blocca recupero con Git nativo.
Parametro `ref` di `checkout_repository` indica branch base upstream già esistente; ometterlo usa default.
Branch nuove si creano dopo checkout con Git. Preparazione fallita prima di registrare base può essere
ritentata correggendo `ref`, senza cancellare file locali; checkout già pronti mantengono base fissata.
Chiave privata App e token amministrativo rimangono nel server.

Autore e committer sono `<app-slug>[bot]`, email `<bot-user-id>+<app-slug>[bot]@users.noreply.github.com`.
ID bot viene risolto da GitHub, distinto da App ID. Nessun fallback identità generica o host.
Runtime inietta variabili Git e checkout configura identità locale. Push verifica autore e committer
di ogni commit introdotto dopo base iniziale; identità diversa blocca pubblicazione senza riscrivere storia.
Push gestito esclude da validazione sia snapshot iniziale sia storico della base upstream aggiornata,
così merge di nuovi commit upstream non vengono scambiati per commit creati dall'agente.
Git nativo usa identità bot iniettata; token App identifica attore che pubblica, non riscrive autore di commit esistenti.
Attribuzione bot non implica firma crittografica dei commit.

## Verifiche

`npm test`, `npm run lint`, `npm run typecheck`.
`test/single-engine.test.ts` prova manuale/Linear nello stesso scheduler con provider simulati.
`OVERLORD_V4_COMPOSE_TEST=1` abilita fixture Compose isolata, senza AI o scritture provider.
Suite Docker e SSH richiedono rispettivi flag descritti in test.
