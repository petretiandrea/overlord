# Overlord

Overlord esegue task di sviluppo in Dev Container dedicati. Linear è primo trigger; core task/run/workspace non dipende da Linear. Prima recipe: `overlord.yaml` nel repository; primo agente: Codex CLI. HTTP usa Express; [guida integrazione Linear Agents](docs/linear-agent-api-guide.md) documenta contratto API e scelta SDK.

Dev Container è modulo di esecuzione in `src/integrations/devcontainer/`. `WorkspaceRunner` usa interfaccia `ExecutionEnvironment` per avvio, comandi e arresto; solo `src/main.ts` collega implementazione Docker al core. Codex esegue comandi senza sandbox interno: Docker fornisce isolamento, mentre `bubblewrap` interno richiede namespace non disponibili nel container.

## Requisiti

- Node.js 22+, Docker, Git
- Repository Git con `overlord.yaml` e `devcontainer.json`
- Codex CLI installato **nel Dev Container** e sull'host; login ChatGPT condiviso nel data dir Overlord
- Per PR GitHub: `gh` installato e autenticato sull'host, Git con permesso push e identità commit configurata
- Per Linear: app OAuth Agent, webhook HTTPS pubblico e signing secret

## Avvio

```sh
npm ci
cp docs/examples/projects.yaml projects.yaml
# Modificare repository e policy in projects.yaml
cp docs/examples/linear.yaml linear.yaml
# Se si abilita Linear: modificare mapping in linear.yaml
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

Aprire `http://127.0.0.1:3000/setup` per stato credenziali e login Codex/GitHub. La pagina richiede token amministrativo per ogni azione e conserva token solo nella scheda corrente. Server può partire anche prima del login Codex; task richiedono login prima di avviarsi. Dopo configurazione OAuth Linear, stessa pagina avvia installazione app nel workspace.

Senza variabili Linear, API core resta utilizzabile; route `/linear/*` non sono montate. Per integrare Linear, configurare webhook su `https://overlord.example.com/linear/webhook` per **Agent session events**. Installare app con OAuth `actor=app`, scope `read,write,app:assignable,app:mentionable`. Ottenere URL installazione:

```sh
curl -i -H "Authorization: Bearer $OVERLORD_API_TOKEN" https://overlord.example.com/linear/install
```

Aprire URL nell'header `Location` e completare installazione come admin Linear. In alternativa, per prova con installazione esistente: `LINEAR_ACCESS_TOKEN` nell'ambiente Overlord.

File core: [projects.yaml](docs/examples/projects.yaml). Mapping integrazione: [linear.yaml](docs/examples/linear.yaml), percorso configurabile con `LINEAR_CONFIG`. File per repository: [overlord.yaml](docs/examples/overlord.yaml), [specifica](docs/recipe-v1.md). `npm run auth -- setup` importa login Codex host esistente oppure apre login ChatGPT direttamente in `OVERLORD_DATA_DIR/codex-home`. Importa sessione `gh` host esistente oppure apre login GitHub in `OVERLORD_DATA_DIR/github`; configura helper Git. Tutti i progetti riusano queste credenziali. Se login Codex host usa posizione diversa, impostare `OVERLORD_CODEX_AUTH_FILE`. `publishPullRequest: false` disabilita commit/push/PR automatici; `true` crea PR draft con titolo ricavato dal task.

## API core

Route core: `/health` è pubblica; altre richiedono `Authorization: Bearer <OVERLORD_API_TOKEN>`. Con integrazione Linear, `/linear/webhook` e `/linear/callback` sono pubbliche; `/linear/install` richiede token admin.

| Metodo | Path | Funzione |
| --- | --- | --- |
| POST | `/tasks` | `{"projectId":"backend","prompt":"...","idempotencyKey":"..."}` |
| GET | `/tasks/:id` | Stato e run |
| GET | `/tasks/:id/events?after=0` | Eventi persistenti |
| POST | `/tasks/:id/instructions` | `{"prompt":"...","idempotencyKey":"..."}` |
| POST | `/tasks/:id/cancel` | Arresto |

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
