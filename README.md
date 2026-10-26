# Overlord

Overlord esegue task di sviluppo in Dev Container dedicati. Linear è primo trigger; core task/run/workspace non dipende da Linear. Prima recipe: `overlord.yaml` nel repository; primo agente: Codex CLI. HTTP usa Express; [guida integrazione Linear Agents](docs/linear-agent-api-guide.md) documenta contratto API e scelta SDK.

Moduli npm workspace: `packages/core` possiede task, run, store, recipe e interfacce; `packages/codex`, `packages/devcontainer`, `packages/github` e `packages/linear` implementano adapter. Solo `src/main.ts` li collega. `WorkspaceRunner` usa interfacce `AgentRunner` ed `ExecutionEnvironment`: Codex esegue dentro Dev Container. Docker fornisce isolamento; `bubblewrap` interno richiede namespace non disponibili nel container.

[Confronto con Cyrus](docs/cyrus-runtime-review.md): login ChatGPT e scelta `codex exec`/app-server.

## Requisiti

- Node.js 22+, Docker, Git
- Repository Git con `overlord.yaml` e `devcontainer.json`
- Codex CLI installato **nel Dev Container** e sull'host; login ChatGPT condiviso nel data dir Overlord
- Per PR GitHub: `gh` nel Dev Container; GitHub App configurata e installata sul repository
- Per Linear: app OAuth Agent, webhook HTTPS pubblico e signing secret

## Avvio

```sh
npm ci
export OVERLORD_API_TOKEN='<token-amministratore>'
npm run dev
```

Aprire `http://127.0.0.1:3000/` per usare la console React: Attività, Workspace, Progetti, Integrazioni e Agente. `/setup` e `/dashboard` restano ingressi compatibili. La console richiede token amministrativo per le API e lo conserva solo nella scheda corrente. [Guida auth](docs/auth-setup.md) descrive flussi ispirati a Cyrus e setup GitHub App. Eventi e runtime sono aggiornati automaticamente e restano in `state.db` dopo il riavvio.

Nella sezione **Agente** si possono creare skill globali e registrare server MCP HTTP o stdio per Codex. Le skill specifiche del progetto vanno nel repository sotto `.agents/skills/<nome>/SKILL.md`. [Guida UI e configurazione agente](docs/ui-and-agent-settings.md).

Per Linear, pagina genera manifest Agent con callback `/linear/callback` e webhook `/linear/webhook`. Serve URL HTTPS pubblico raggiungibile da Linear. Credenziali app si inseriscono nella pagina; adapter si attiva senza riavvio. OAuth usa `actor=app`, scope `read,write,app:assignable,app:mentionable`. URL installazione disponibile anche via API:

```sh
curl -i -H "Authorization: Bearer $OVERLORD_API_TOKEN" https://overlord.example.com/linear/install
```

Aprire URL nell'header `Location` e completare installazione come admin Linear.

Registro progetti e mapping Linear persistono in `OVERLORD_DATA_DIR/state.db` (default `.overlord/state.db`) e si configurano da `/setup`. Credenziali Linear App vivono in `OVERLORD_DATA_DIR/linear-app.json`; token OAuth delle installazioni vivono nel database. Login Codex vive in `OVERLORD_DATA_DIR/codex-home`; GitHub App in `github-app.json`. Tutti i progetti riusano credenziali globali. Host mantiene repository Git condiviso e crea un worktree per Workspace; Dev Container monta anche directory Git condivisa per consentire `git` all'agente. Host fornisce credenziali GitHub App al Dev Container quando l'app è installata sul repository; gli altri repository usano Git senza tali credenziali. Agente decide se usare commit, push o PR in base al task e può usare Linear tramite MCP, inclusa API GraphQL. Overlord inoltra a Linear URL PR riportato dall'agente, senza interrogare GitHub. File per repository: [overlord.yaml](docs/examples/overlord.yaml), [specifica](docs/recipe-v1.md).

## API core

Route core: `/health` è pubblica; altre richiedono `Authorization: Bearer <OVERLORD_API_TOKEN>`. Con integrazione Linear, `/linear/webhook` e `/linear/callback` sono pubbliche; `/linear/install` richiede token admin.

| Metodo | Path | Funzione |
| --- | --- | --- |
| GET | `/projects` | Elenco progetti registrati |
| POST | `/projects` | Crea o aggiorna progetto |
| GET | `/workspaces` | Elenco Workspace e stato checkout |
| GET | `/workspaces/:id` | Workspace, Task collegati e runtime associato |
| POST | `/tasks` | `{"projectId":"backend","prompt":"...","idempotencyKey":"..."}` |
| GET | `/tasks/:id` | Stato, run, Workspace e runtime |
| GET | `/tasks/:id/events?after=0` | Eventi persistenti |
| POST | `/tasks/:id/instructions` | `{"prompt":"...","idempotencyKey":"..."}` |
| POST | `/tasks/:id/cancel` | Arresto |

Con Linear attivo: `GET /linear/catalog` elenca team e progetti disponibili; `GET /linear/mappings`, `PUT /linear/mappings/:projectId` e `DELETE /linear/mappings/:projectId` gestiscono collegamenti. Ogni collegamento contiene `teamId` oppure `linearProjectId`. Routing: scelta già salvata per issue → repository di PR GitHub collegata → `repo: outbox-go` nella descrizione o nel titolo → tag legacy `[repo=ID]` → label `repo:ID` → progetto Linear → team. Il resolver indipendente da Linear confronta indicazione `repo:` con progetti registrati e repository installati sulla GitHub App; accetta prefissi e piccoli refusi solo con risultato univoco. Match GitHub nuovo crea progetto con branch predefinito, recipe `overlord.yaml` e PR abilitate. Se repository resta incerto, agente chiede quale usare nel thread Linear e verifica risposta prima di creare task. Se manca solo scelta tra progetti Overlord già registrati, agente chiede progetto.

Linear `created` crea Task della sessione e riusa Workspace di stessa organizzazione, issue e progetto Overlord. Ogni sessione conserva Run e thread Codex distinti; Run dello stesso Workspace sono serializzati. `prompted` aggiunge Run al Task della sessione; `stop` cancella quella sessione. Un progetto diverso usa Workspace diverso. Workspace precedenti alla migrazione restano separati. PR GitHub collegate all'issue entrano nel prompt e hanno precedenza sul branch iniziale `overlord/<taskId>`: l'agente usa PR e branch esistenti. Attività Linear mostrano checkout, provisioning Dev Container, verifiche, azioni Codex e cleanup; provisioning lungo invia aggiornamento ogni 30 secondi. Comandi Codex sono descritti per categoria senza pubblicare argomenti o output. Webhook firmati entrano in inbox SQLite; eventi di stato escono tramite outbox persistente. Ingressi futuri possono chiamare stessa API/core.

Nei task Linear, Codex riceve MCP `overlord_linear`: legge issue corrente, crea issue nel team corrente (opzionalmente sottoissue), aggiorna titolo/descrizione/stato dell'issue corrente e aggiunge commenti espliciti. Token OAuth Linear resta sull'host; container riceve token temporaneo revocato a fine run. Bridge MCP usa `host.docker.internal` su Docker Desktop.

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

Overlord valida `overlord.yaml`; se manca o ha YAML/schema invalido, genera Dev Container predefinito nella directory dello Workspace e avvisa nel thread Linear. Se `devcontainer up` fallisce, run e runtime registrano errore e Overlord rimuove subito eventuale container incompleto. Nessun ambiente alternativo viene avviato. Dopo 15 minuti senza Run attivi il container viene sospeso; un nuovo Run lo riavvia. Worktree e container vengono rimossi dopo `retainWorkspaceHours` (48 ore per recipe predefinita), quando tutti i Task collegati sono terminali. Stato e identità runtime sono disponibili in `GET /tasks/:id`. Prima esecuzione scarica immagine universale e installa Codex CLI. `devcontainer.json` può definire mount e comandi Docker: registrare solo repository amministrati da persone fidate. Credenziale Codex è accessibile dentro container dei task; copia privata vive sotto `OVERLORD_DATA_DIR/codex-home`. Chiave GitHub App resta sull'host; token limitato al repository viene rinnovato durante il run e scritto in file privato nel container. `git` e `gh` leggono il token corrente a ogni comando. Nessuna credenziale va salvata nel repository o nell'immagine.
