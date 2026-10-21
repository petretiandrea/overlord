# Overlord

Overlord esegue task di sviluppo in Dev Container dedicati. Linear è primo trigger; core task/run/workspace non dipende da Linear. Prima recipe: `overlord.yaml` nel repository; primo agente: Codex CLI. HTTP usa Express; [guida integrazione Linear Agents](docs/linear-agent-api-guide.md) documenta contratto API e scelta SDK.

Moduli npm workspace: `packages/core` possiede task, run, store, recipe e interfacce; `packages/codex`, `packages/devcontainer`, `packages/github` e `packages/linear` implementano adapter. Solo `src/main.ts` li collega. `WorkspaceRunner` usa interfacce `AgentRunner` ed `ExecutionEnvironment`: Codex esegue dentro Dev Container. Docker fornisce isolamento; `bubblewrap` interno richiede namespace non disponibili nel container.

[Confronto con Cyrus](docs/cyrus-runtime-review.md): login ChatGPT e scelta `codex exec`/app-server.

## Requisiti

- Node.js 22+, Docker, Git
- Repository Git con `overlord.yaml` e `devcontainer.json`
- Codex CLI installato **nel Dev Container** e sull'host; login ChatGPT condiviso nel data dir Overlord
- Per PR GitHub: `gh` installato e autenticato sull'host, Git con permesso push e identità commit configurata
- Per Linear: app OAuth Agent, webhook HTTPS pubblico e signing secret

## Avvio

```sh
npm ci
export OVERLORD_API_TOKEN='<token-amministratore>'
npm run auth -- setup
npm run auth -- status
# Solo per integrazione Linear:
export LINEAR_WEBHOOK_SECRET='<signing-secret>'
export LINEAR_CLIENT_ID='<client-id>'
export LINEAR_CLIENT_SECRET='<client-secret>'
export LINEAR_REDIRECT_URI='https://overlord.example.com/linear/callback'
export HOST=0.0.0.0
npm run dev
```

Aprire `http://127.0.0.1:3000/setup` per login Codex/GitHub, creazione progetti e collegamento a team o progetti Linear. La pagina richiede token amministrativo per ogni azione e conserva token solo nella scheda corrente. Server può partire anche prima del login Codex; task richiedono login prima di avviarsi. Dopo configurazione OAuth Linear, stessa pagina avvia installazione app nel workspace.

Senza variabili Linear, API core resta utilizzabile; route `/linear/*` non sono montate. Per integrare Linear, configurare webhook su `https://overlord.example.com/linear/webhook` per **Agent session events**. Installare app con OAuth `actor=app`, scope `read,write,app:assignable,app:mentionable`. Ottenere URL installazione:

```sh
curl -i -H "Authorization: Bearer $OVERLORD_API_TOKEN" https://overlord.example.com/linear/install
```

Aprire URL nell'header `Location` e completare installazione come admin Linear. In alternativa, per prova con installazione esistente: `LINEAR_ACCESS_TOKEN` nell'ambiente Overlord.

Registro progetti e mapping Linear persistono in `OVERLORD_DATA_DIR/state.db` (default `.overlord/state.db`). [projects.yaml](docs/examples/projects.yaml) e [linear.yaml](docs/examples/linear.yaml) restano import opzionale per installazioni precedenti: Overlord importa progetti solo se registro è vuoto e mapping Linear una volta. Dopo import, modificare dati da `/setup`; YAML non è sincronizzato. File per repository: [overlord.yaml](docs/examples/overlord.yaml), [specifica](docs/recipe-v1.md). `npm run auth -- setup` importa login Codex host esistente oppure apre login ChatGPT direttamente in `OVERLORD_DATA_DIR/codex-home`. Importa sessione `gh` host esistente oppure apre login GitHub in `OVERLORD_DATA_DIR/github`; configura helper Git. Tutti i progetti riusano queste credenziali. Se login Codex host usa posizione diversa, impostare `OVERLORD_CODEX_AUTH_FILE`. `publishPullRequest: false` disabilita commit/push/PR automatici; `true` crea PR draft con titolo ricavato dal task.

## API core

Route core: `/health` è pubblica; altre richiedono `Authorization: Bearer <OVERLORD_API_TOKEN>`. Con integrazione Linear, `/linear/webhook` e `/linear/callback` sono pubbliche; `/linear/install` richiede token admin.

| Metodo | Path | Funzione |
| --- | --- | --- |
| GET | `/projects` | Elenco progetti registrati |
| POST | `/projects` | Crea o aggiorna progetto |
| POST | `/tasks` | `{"projectId":"backend","prompt":"...","idempotencyKey":"..."}` |
| GET | `/tasks/:id` | Stato e run |
| GET | `/tasks/:id/events?after=0` | Eventi persistenti |
| POST | `/tasks/:id/instructions` | `{"prompt":"...","idempotencyKey":"..."}` |
| POST | `/tasks/:id/cancel` | Arresto |

Con Linear attivo: `GET /linear/catalog` elenca team e progetti disponibili; `GET /linear/mappings`, `PUT /linear/mappings/:projectId` e `DELETE /linear/mappings/:projectId` gestiscono collegamenti. Ogni collegamento contiene `teamId` oppure `linearProjectId`. Progetto Linear specifico prevale su fallback team.

Linear `created` crea Task; `prompted` aggiunge Run; segnale `stop` cancella. Webhook firmati entrano in inbox SQLite; eventi di stato escono tramite outbox persistente. Ingressi futuri possono chiamare stessa API/core.

## Verifiche

```sh
npm run format
npm test
npm run lint
npm run typecheck
npm run build
RUN_DOCKER_INTEGRATION=1 npm test
```

Test Docker usa Codex simulato nel container e non chiama OpenAI o Linear. Per il pilota `outbox-go`, avviare `.overlord/pilot/start.sh` e usare API core.

Per configurare credenziali globali del pilota prima dell'avvio:

```sh
OVERLORD_DATA_DIR=.overlord/pilot/data npm run auth -- setup
sh .overlord/pilot/start.sh
```

Per prova end-to-end con Linear e PR GitHub, seguire [pilota Linear](docs/linear-pilot.md).

## Confine di fiducia

Overlord valida `overlord.yaml`. `devcontainer.json` può definire mount e comandi Docker: registrare solo repository amministrati da persone fidate. Credenziale Codex è accessibile dentro container dei task; copia privata vive sotto `OVERLORD_DATA_DIR/codex-home`. Configurazione GitHub vive sotto `OVERLORD_DATA_DIR/github` e resta sull'host. Nessuna credenziale va salvata nel repository o nell'immagine.
