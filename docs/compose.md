# Docker Compose

Compose avvia controller Overlord, worker Docker TLS e tunnel Cloudflare.
Volumi overlord_data, docker_data e docker_certs conservano configurazione, file,
immagini e certificati. Non collegare più controller allo stesso volume.

## Preparazione

Docker Desktop con container Linux e Compose 2.24+. Copiare .env.example in .env:

| Variabile | Uso |
| --- | --- |
| OVERLORD_API_TOKEN | Token amministrativo casuale per UI/API |
| CODEX_AUTH_FILE | Percorso assoluto auth.json Codex host |
| CLOUDFLARE_TUNNEL_TOKEN | Token tunnel Cloudflare |
| OVERLORD_ORCHESTRATION_CONFIG | Seed iniziale, default deploy/orchestration.json |

Su Windows usare percorso con slash e virgolette se contiene spazi.
Auth Codex è montato read-only e copiato nella home privata nel volume.

```sh
docker compose config --quiet
docker compose up -d --build
docker compose ps
```

Console: http://127.0.0.1:3000/. Inserire token amministrativo.
Tunnel deve indirizzare hostname pubblico verso http://overlord:3000.
Usare hostname HTTPS pubblico per callback Linear/GitHub.

## Configurazione iniziale

Seed viene copiato solo al primo avvio in /overlord/data/orchestration.json.
Catalogo Agenti vive in execution.db; configurazione JSON contiene agents: [].
Unico profilo iniziale: Agente generale. Unica sorgente iniziale: cartella vuota.
Nessun repository dimostrativo, regola o profilo viene importato.

Controller prepara immagine Codex predefinita nel worker se manca.
Healthcheck concede fino a dieci minuti per preparazione iniziale.
Nessuna chiamata AI parte senza lavoro.

Configura agente in Agenti, connessioni in Connessioni, storage in File dei lavori.
Repository mostra catalogo GitHub App: nessuna registrazione obbligatoria.
Ogni lavoro può aggiungere più checkout nel proprio workspace durante esecuzione.
Dopo installazione OAuth Linear, ingresso organizzazione compare in Regole Linear.
Crea regola esplicita prima di delegare issue o menzionare bot.

Endpoint strumenti repository viene risolto automaticamente sulla rete privata Compose.
Per compute SSH esterno configura `OVERLORD_EXECUTION_TOOLS_URL` in `.env.orchestration`
con URL HTTPS controller raggiungibile dal compute. Endpoint usa token temporanei per esecuzione,
distinti da token API amministrativo. Autore e committer Git usano bot della GitHub App;
push gestito rifiuta nuovi commit con identità diversa.

Modifiche UI persistono senza restart. Permessi e registrazioni backend richiedono restart.
Per pausa imposta execution.enabled: false nella configurazione attiva.

```sh
docker compose cp overlord:/overlord/data/orchestration.json ./orchestration.active.json
# Modificare copia preservando revision e cataloghi correnti.
docker compose cp ./orchestration.active.json overlord:/overlord/data/orchestration.json
docker compose restart overlord
```

Secrets opzionali di adapter configurati possono essere definiti in .env.orchestration,
file ignorato da Git. Dopo modifica variabili ricreare controller.

## Storage e isolamento

Core e agenti sono separati: compute monta solo workspace proprio.
Database, home amministrativa e socket Docker non vengono montati nel compute.
Worker usa TLS, porta daemon non pubblicata. Preflight verifica percorsi durevoli condivisi.
Checkout e cartelle vengono assegnati a UID:GID non-root configurato.

execution.db contiene catalogo agenti e stato core.
state.db conserva credenziali OAuth e inbox Linear.
Restart non importa dati da directory esterne o altri formati.

## SSH

Preparare directory con id_ed25519 e known_hosts verificato.
Impostare OVERLORD_SSH_DIRECTORY in .env, registrare backend/provider workspace
nella configurazione e usare sempre entrambi file Compose:

```sh
docker compose -f compose.yaml -f compose.ssh.yaml up -d --build
```

Chiave viene copiata in tmpfs privato 0600; nessuna porta SSH pubblicata.

## Verifica

```powershell
$env:OVERLORD_V4_COMPOSE_TEST = "1"
node --import tsx --test --test-reporter=spec test/compose-runtime-v4.test.ts
```

Fixture isolata verifica TLS, scrittura non-root, restart e archivio/ripristino file.
Non usa AI o scritture provider.

docker compose down conserva volumi. Aggiungere -v cancella dati e credenziali persistenti.

## Rilascio sicuro

```powershell
node deploy/release.mjs            # tag = SHA corto di HEAD
node deploy/release.mjs --dry-run  # mostra i comandi senza eseguirli
```

Sequenza: build (servizio attivo) → `POST /engine/drain` (nessuna nuova esecuzione; consegne in uscita proseguono) → attesa `active == 0` da `GET /engine/status` (timeout 30 min, poi `resume` e nessuno swap) → `up -d --wait` con `OVERLORD_IMAGE_TAG` → controllo `/health`. Se fallisce, ripristina l'immagine `overlord:previous`. Esecuzioni `queued` restano nel database e ripartono dopo lo swap. Non usa mai `down -v`. Il token si legge da `OVERLORD_API_TOKEN` o `.env`.

`POST /engine/resume` annulla un drain manuale. Il drain è in memoria: un riavvio lo azzera.
