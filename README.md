# Overlord

**[Guida per utilizzatori](docs/guida/README.md)** · Installazione, uso, Linear e architettura.

Overlord esegue task di sviluppo in container Docker dedicati e conversazioni in container Docker riusati per workspace. Repository opzionale: ogni sessione può collegarne più di uno con branch isolati. Linear è primo trigger; core task/run/workspace e piattaforma conversazionale non dipendono da Linear. Prima recipe: `overlord.yaml` nel repository; primo agente: Codex CLI. HTTP usa Express; [guida integrazione Linear Agents](docs/linear-agent-api-guide.md) documenta contratto API e scelta SDK. [Piattaforma conversazionale](docs/conversation-platform.md) descrive sessioni, accesso al repository e richiesta di workspace.

Moduli npm workspace: `packages/core` possiede task, run, store, recipe e interfacce; `packages/codex`, `packages/acp`, `packages/docker`, `packages/github` e `packages/linear` implementano adapter. Solo `src/main.ts` li collega. `WorkspaceRunner` usa interfacce `AgentRunner` ed `ExecutionEnvironment`: agente e runtime sono selezionati separatamente. Docker fornisce isolamento; `bubblewrap` interno richiede namespace non disponibili nel container. [Confini dei package](docs/package-boundaries.md).

[Confronto con Cyrus](docs/cyrus-runtime-review.md): login ChatGPT e scelta `codex exec`/app-server.

## Requisiti

- Node.js 22+, Docker, Git
- Repository Git; `overlord.yaml` seleziona immagine o Dockerfile di progetto
- Codex CLI sull'host per gestione; in immagine Docker per task Codex. Runtime base conversazionale include Codex nell'immagine Docker; login ChatGPT vive nel data dir Overlord
- Per PR GitHub: `gh` nel container Docker; GitHub App configurata e installata sul repository
- Per Linear: app OAuth Agent, webhook HTTPS pubblico e signing secret

## Avvio

[Avvio semplificato con Docker Compose e tunnel Cloudflare](docs/compose.md).

```sh
npm ci
export OVERLORD_API_TOKEN='<token-amministratore>'
npm run dev
```

Aprire `http://127.0.0.1:3000/` per usare la console React: Attività, Workspace, Progetti, Integrazioni e Agente. `/setup` e `/dashboard` restano ingressi compatibili. La console richiede token amministrativo per le API e lo conserva solo nella scheda corrente. [Guida auth](docs/auth-setup.md) descrive flussi ispirati a Cyrus e setup GitHub App. Eventi e runtime sono aggiornati automaticamente e restano in `state.db` dopo il riavvio.

**Attività → Azioni agente** distingue comandi, file, tool, web e permessi da eventi operativi. **Workspace** aggrega azioni di conversazione e task; `GET /workspaces/:id` include `actions` (ultime 200). Record azione escludono argomenti dei comandi e output. UI carica eventi task incrementali e conserva 500 record recenti. `GET /tasks/:id/events` esclude JSON provider grezzo; `?raw=1` lo espone solo con token amministrativo. Eventi grezzi restano nel database per adapter Linear e diagnostica.

Run Docker conservano output nel container; SQLite registra lease di attachment e byte già elaborati insieme agli eventi. Riavvio del servizio stacca lo stream senza terminare il processo e riprende dal cursore salvato. Attività distingue `running`, `reconnecting` e `needs_attention` quando esito è incerto; `GET /tasks/:id` espone `workState`, `workReason` e attachment dei Run. Workspace segnala sessioni interrotte.

Nella sezione **Agente** si possono creare skill globali e registrare server MCP HTTP o stdio per Codex. Le skill specifiche del progetto vanno nel repository sotto `.agents/skills/<nome>/SKILL.md`. [Guida UI e configurazione agente](docs/ui-and-agent-settings.md).

Per Linear, pagina genera manifest Agent con callback `/linear/callback` e webhook `/linear/webhook`. Serve URL HTTPS pubblico raggiungibile da Linear. Credenziali app si inseriscono nella pagina; adapter si attiva senza riavvio. OAuth usa `actor=app`, scope `read,write,app:assignable,app:mentionable`. URL installazione disponibile anche via API:

```sh
curl -i -H "Authorization: Bearer $OVERLORD_API_TOKEN" https://overlord.example.com/linear/install
```

Aprire URL nell'header `Location` e completare installazione come admin Linear.

Registro progetti e mapping Linear persistono in `OVERLORD_DATA_DIR/state.db` (default `.overlord/state.db`) e si configurano da `/setup`. Credenziali Linear App vivono in `OVERLORD_DATA_DIR/linear-app.json`; token OAuth delle installazioni vivono nel database. Login Codex vive in `OVERLORD_DATA_DIR/codex-home`; GitHub App in `github-app.json`. Tutti i progetti riusano credenziali globali. Host mantiene repository Git condiviso e crea un worktree per Workspace; Container Docker monta anche directory Git condivisa per consentire `git` all'agente. Host fornisce credenziali GitHub App al container Docker quando l'app è installata sul repository; gli altri repository usano Git senza tali credenziali. Agente decide se usare commit, push o PR in base al task e può usare Linear tramite MCP, inclusa API GraphQL. Overlord inoltra a Linear URL PR riportato dall'agente, senza interrogare GitHub. File per repository: [overlord.yaml](docs/examples/overlord.yaml), [runtime Docker](docs/docker-runtime.md).

## API core

Route core: `/health` è pubblica; altre richiedono `Authorization: Bearer <OVERLORD_API_TOKEN>`. Con integrazione Linear, `/linear/webhook` e `/linear/callback` sono pubbliche; `/linear/install` richiede token admin.

| Metodo | Path                        | Funzione                                                        |
| ------ | --------------------------- | --------------------------------------------------------------- |
| GET    | `/projects`                 | Elenco progetti registrati                                      |
| POST   | `/projects`                 | Crea o aggiorna progetto                                        |
| GET    | `/workspaces`               | Elenco Workspace e stato checkout                               |
| GET    | `/workspaces/:id`           | Workspace, repository, branch, sessioni, Task e runtime         |
| POST   | `/tasks`                    | `{"projectId":"backend","prompt":"...","agentSelection":{"provider":"codex","model":"...","effort":"high"}}` |
| GET    | `/tasks/:id`                | Stato, run, Workspace e runtime                                 |
| GET    | `/tasks/:id/events?after=0` | Eventi persistenti                                              |
| POST   | `/tasks/:id/instructions`   | `{"prompt":"...","idempotencyKey":"..."}`                       |
| POST   | `/tasks/:id/cancel`         | Arresto                                                         |

## Webhook e routing Linear

Manifest sottoscrive `AgentSessionEvent` e `AppUserNotification`. Installazioni esistenti devono abilitare anche notifiche inbox per ricevere menzioni nei commenti di progetto. `GET /linear/catalog` elenca team e progetti; `GET /linear/mappings`, `PUT /linear/mappings/:projectId` e `DELETE /linear/mappings/:projectId` gestiscono collegamenti. Ogni mapping associa un progetto Overlord a **un** `linearProjectId` oppure `teamId`.

### Ricezione

`POST /linear/webhook` verifica HMAC-SHA256 sul body originale (`Linear-Signature`), `Linear-Timestamp` entro 60 secondi e presenza di `Linear-Delivery`. Salva consegna in inbox SQLite prima di rispondere `{ "accepted": true }`; consegna duplicata risponde `{ "accepted": false }`. Elaborazione avviene fuori dalla richiesta HTTP, in ordine per Agent Session o thread di commenti. Errori restano pendenti con retry esponenziale. Segnale `stop` cancella subito Task e route pendente, prima di recuperare credenziali Linear. Token OAuth e sessioni sono associati a `organizationId`.

| Webhook                                                     | Azione                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AgentSessionEvent/created`                                 | Pubblica subito activity `thought`, recupera issue e sceglie progetto/repository. Se scelta è univoca, crea Task e Run nell'ambiente della recipe (Docker predefinito). Consegna ripetuta non crea secondo Task per stessa sessione.                                                                                                                                                                                                                                           |
| `AgentSessionEvent/prompted` con `signal: stop`             | Annulla Task, impedisce nuovi Run e prova a confermare con activity `response`.                                                                                                                                                                                                                                                                                                                                                                                                       |
| `AgentSessionEvent/prompted` mentre scelta è pendente       | Interpreta risposta come repository (`repo: owner/name` o nome) oppure ID progetto Overlord; se invalida ripropone scelta, se valida crea Task.                                                                                                                                                                                                                                                                                                                                       |
| `AgentSessionEvent/prompted` con Task esistente             | Aggiunge istruzione/Run allo stesso Task; include PR collegate nel prompt. Se `created` non ha ancora creato Task, ritenta webhook.                                                                                                                                                                                                                                                                                                                                                   |
| `AppUserNotification/projectCommentMention`                 | Avvia o riprende conversazione Overlord nel thread del commento. Mapping esatto `linearProjectId` può fornire checkout iniziale e recipe. Agente lavora nel workspace isolato e scrivibile, può collegare repository tramite GitHub App e risponde nel commento. Se richiede dipendenze della recipe e progetto Linear ha un solo team, policy autorizza handoff e adapter crea issue e Agent Session: successivo `created` avvia Task nel runtime della recipe. |
| `AppUserNotification/issueCommentMention` e altre notifiche | Non avviano direttamente Task: menzioni/deleghe su issue usano `AgentSessionEvent` nativo, evitando duplicati. Eventi non riconosciuti sono archiviati come elaborati.                                                                                                                                                                                                                                                                                                                |

Conversazioni di progetto sono indicizzate per organizzazione e thread; turni sono serializzati e deduplicati per commento. Risposta e ID di commento/issue vengono persistiti per retry. Senza mapping repository, agente può usare il runtime generico e collegare repository GitHub; creazione di issue e Agent Session per handoff di progetto richiede mapping e un solo team Linear.

Ogni conversazione usa workspace isolato e scrivibile, con repository iniziale opzionale. Tool `list_repositories` e `attach_repository` collegano più repository tramite GitHub App; Git e `gh` usano token temporanei per `git push` e `gh pr create`, anche nello stesso turno dell'attach. La skill `overlord-runtime-request` guida handoff al runtime della recipe solo quando servono dipendenze ulteriori. Overlord verifica policy, promuove Workspace a Task e riprende thread nativo. Azioni Linear usano tool `overlord_linear` indipendentemente dai repository. Codex risponde in testo libero; richieste runtime passano tramite tool. Task e Run conservano origine e tracciamento distinti. Task conserva requisito `project-execution`: recipe `host-readonly` viene rifiutata; `overlord.yaml` sceglie runtime e Dockerfile o immagine preparano dipendenze. Agente non controlla Docker direttamente. Turni già persistiti con `workspaceRequest` restano compatibili. [Architettura](docs/guida/architettura.md).

### Scelta repository per `created`

Ordine applicato all'issue della Agent Session:

1. **Route salvata** per coppia `organizationId`/issue, se progetto Overlord esiste ancora.
2. **PR GitHub collegate**: se puntano a un solo repository distinto, quel repository diventa hint `repo:`. In assenza di hint PR univoco, usa prima occorrenza `repo:` a inizio riga (anche in elenco) nella descrizione o nel titolo issue. Hint esplicito non risolto o ambiguo blocca i fallback automatici.
3. **Resolver repository**: confronta hint con progetti registrati e repository visibili alla GitHub App; accetta nome completo, prefisso di almeno 4 caratteri o piccolo refuso su almeno 5 caratteri, solo con risultato univoco. Repository GitHub scoperto viene registrato come progetto con branch predefinito, recipe `overlord.yaml` e concorrenza `1`.
4. **Tag legacy** `[repo=ID]` nella descrizione, purché ID progetto sia registrato.
5. **Label** `repo:ID` sull'issue, se identifica un solo progetto registrato.
6. **Mapping Linear**: prima `linearProjectId` esatto; se non esiste mapping per quel progetto Linear, `teamId`. Serve un solo progetto Overlord idoneo.
7. **Progetto unico** solo se issue non appartiene a progetto Linear, non esistono mapping e Overlord registra un solo progetto.
8. **Nome progetto Linear** come ultimo hint repository, convertendo spazi in `-`, se nessuna route è stata trovata e non esisteva hint esplicito.

Tag legacy con ID inesistente o più label `repo:ID` impediscono i fallback successivi di `routeIssue`; il nome progetto Linear può comunque essere tentato all'ultimo passo se non c'era hint esplicito. Con piattaforma agente configurata, route univoca fornisce checkout leggibile alla sessione; senza route, la sessione parte senza repository. Hint `repo:` esplicito non risolto richiede selezione. Scelta successiva collega repository alla stessa sessione. Solo richiesta di runtime crea Task. Label `overlord:provider/*`, `overlord:model/*`, `overlord:effort/*` selezionano agente/modello/effort: massimo una per tipo; provider supportato `codex`. Precedenza: label → recipe → default Codex. Label `overlord:model/default` e `overlord:effort/default` ignorano il rispettivo valore nella recipe. Modello deve essere configurato; effort deve comparire nel catalogo. Label non valide producono activity `error` e bloccano avvio sessione.

Ogni Agent Session Linear conserva thread e Workspace tra turni. Richiesta di esecuzione crea Task nello stesso Workspace; Task di stesso `organizationId`, issue e progetto Overlord riusano Workspace attivo. Run nello stesso Workspace sono serializzati. Branch di Task usa `issue.branchName`, altrimenti identifier minuscolo; se non disponibile usa `overlord/<taskId>`. Prompt iniziale include contesto webhook, titolo/descrizione issue e URL PR collegate. Risposte iniziali sono attività Linear; progressi, risultato, errori e URL PR del Task escono tramite outbox persistente. Runtime e checkout vengono conservati per follow-up fino alla retention configurata.

Nelle sessioni Linear, Codex riceve MCP `overlord_linear` anche senza repo: legge issue corrente, crea issue nel team corrente (opzionalmente sottoissue), aggiorna titolo/descrizione/stato dell'issue corrente e aggiunge commenti espliciti. Token OAuth Linear resta sull'host; container riceve token temporaneo revocato a fine turno. Bridge MCP usa `host.docker.internal` su Docker Desktop.

## Ambienti e agenti sperimentali

Recipe `version: 1` con `devcontainer` resta leggibile tramite traduttore interno. Recipe `version: 2` seleziona `docker` con immagine o Dockerfile, oppure `host-readonly`. Quest'ultimo richiede `OVERLORD_ALLOW_HOST_READONLY=1`, ID progetto in `OVERLORD_HOST_READONLY_PROJECTS` (lista separata da virgole), Codex CLI standard e `checks: []`; usa sandbox Codex `read-only`, non riceve token GitHub/Linear e non esegue comandi di progetto. Scegliere questa modalità solo per repository fidati: sandbox read-only non isola letture dell'intero host. Fallimento del container non attiva host come fallback.

Recipe Docker può indicare `setupScript` e `teardownScript` come percorsi nel repository. Overlord verifica percorsi, copia script nel container e li esegue rispettivamente alla creazione e prima della rimozione, anche dopo sospensione. Nessuno script viene eseguito sull'host. [Contratto runtime Docker](docs/docker-runtime.md).

```yaml
version: 2
environment:
  type: host-readonly
agent:
  type: codex
checks: []
limits:
  timeoutMinutes: 30
  retainWorkspaceHours: 24
```

Per agenti ACP, `version: 2` accetta `agent: { type: acp, command: opencode, args: [acp] }` in immagine Docker che contiene il comando. `agent.model` seleziona un modello solo se server ACP pubblica `configOptions` con selettore `model`; `agent.effort` usa selettore `reasoning_effort`, `effort` o `thinking`, oppure ID esplicito `agent.effortOption`. Opzioni e valori pubblicati dal server vengono verificati prima del prompt. Overlord gestisce sessioni ACP su stdio, follow-up, eventi, stop e MCP HTTP se server dichiara supporto. `agent.authMethod` viene accettato solo se dichiarato dal provider. Richieste permessi headless vengono negate per default. `agent.permissions: allow-once` richiede anche opt-in operatore `OVERLORD_ALLOW_ACP_PERMISSIONS=1`; ogni richiesta può autorizzare soltanto opzione ACP `allow_once`. Il repository da solo non può abilitare permessi. Test opt-in `RUN_REAL_ACP_INTEGRATION=1 node --import tsx --test test/acp-real.integration.test.ts` passa con OpenCode 1.19.5 e modello gratuito `opencode/beam-free` nel container Docker: prompt, follow-up, stop durante stream, permesso negato, crash del trasporto, ripresa e chiamata MCP HTTP autenticata con revoca del lease a fine Run. OpenCode dichiara login interattivo `opencode-login`, non verificato nel test headless. Test separato `RUN_REAL_ACP_INTEGRATION=1 node --import tsx --test test/acp-auth-real.integration.test.ts` verifica `authenticate` ChatGPT e creazione sessione con `codex-acp` 0.16.0; prompt con account corrente resta bloccato dal modello non supportato. Server ACP non verificati non sono installati automaticamente. Codex continua a usare `codex exec`; controllo con `codex app-server` resta da implementare.

Pilot ACP per progetto: `OVERLORD_ACP_PROJECTS=project-id` abilita solo ID indicati; rimuovere ID disabilita nuovi Run ACP. I Run ACP richiedono entrambi i pin `agent.version` e `agent.model`; Overlord rifiuta recipe senza pin prima di avviare l'agente e controlla `opencode --version` prima del turno. Immagine Docker deve installare versione corrispondente, per esempio `npm install -g opencode-ai@1.19.5` nel Dockerfile.

```yaml
version: 2
environment:
  type: docker
  dockerfile: .overlord/Dockerfile
  context: .
agent:
  type: acp
  command: opencode
  args: [acp, --pure]
  version: 1.19.5
  model: opencode/beam-free
  permissions: deny
checks: []
limits:
  timeoutMinutes: 90
  retainWorkspaceHours: 48
```

`GET /tasks/:id` espone `agentSession`; `GET /workspaces/:id` espone `agentSessions`. ID nativo viene conservato separatamente da ID Task e workspace. Su Windows nuovi workspace usano clone Git indipendente per rendere `.git` accessibile al container Docker Linux; worktree creati da versioni precedenti richiedono migrazione manuale prima di riaprire container. [Checklist piattaforma](docs/execution-platform-tasks.md) traccia lavoro residuo.

## Verifiche

```sh
npm run format
npm test
npm run lint
npm run typecheck
npm run build
RUN_DOCKER_INTEGRATION=1 npm test
```

Test Docker usa Codex simulato nel container e non chiama OpenAI o Linear. Per prova end-to-end con Linear e PR GitHub, seguire [pilota Linear](docs/linear-pilot.md).

## Confine di fiducia

Policy Dev Container rifiuta mount aggiuntivi, privilegi elevati e comandi host in `devcontainer.json`. Runtime remoto richiede `OVERLORD_RUNTIME_MODE=remote`, `DOCKER_HOST=tcp://…`, `DOCKER_TLS_VERIFY=1`, `DOCKER_CERT_PATH` e percorsi identici condivisi tra server e worker. Preflight verifica mount di workspace e home Codex con container Docker; configurazione fallita impedisce avvio. Modalità locale resta destinata a sviluppo e progetti fidati. Workspace conversazionali senza Task scadono dopo 48 ore; riavvio recupera cleanup interrotto. Sessioni, runtime ed eventi sono visibili in `GET /workspaces/:id`.

Overlord valida `overlord.yaml`; se manca o ha YAML/schema invalido, usa Dockerfile predefinito incluso in Overlord e avvisa nel thread Linear. Se avvio Docker fallisce, run e runtime registrano errore e Overlord rimuove subito eventuale container incompleto. Nessun ambiente alternativo viene avviato. Dopo 15 minuti senza Run attivi il container viene sospeso; un nuovo Run lo riavvia. Worktree e container vengono rimossi dopo `retainWorkspaceHours` (48 ore per recipe predefinita), quando tutti i Task collegati sono terminali. Stato e identità runtime sono disponibili in `GET /tasks/:id`. Prima esecuzione costruisce immagine predefinita con Codex CLI. `devcontainer.json` viene validato: mount aggiuntivi, privilegi elevati e comandi host sono rifiutati. Credenziale Codex è accessibile dentro container dei task; copia privata vive sotto `OVERLORD_DATA_DIR/codex-home`. Chiave GitHub App resta sull'host; token limitato al repository viene rinnovato durante il run e scritto in file privato nel container. `git` e `gh` leggono il token corrente a ogni comando. Nessuna credenziale va salvata nel repository o nell'immagine.
