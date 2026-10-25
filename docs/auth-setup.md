# Autenticazione globale Overlord

`/setup` coordina login; ogni provider conserva credenziali nella directory dati globale (`OVERLORD_DATA_DIR`, default `.overlord`). Progetti e recipe non contengono segreti. Codex usa auth nativa CLI, Linear usa OAuth Agent, GitHub usa GitHub App per operazioni in uscita.

## Codex ChatGPT

Premere **Genera codice Codex**. Overlord esegue `codex login --device-auth` con `CODEX_HOME` globale. Codice compare nella sezione Codex, accanto al pulsante **Copia codice**. Aprire pagina Codex dal link nella stessa sezione e inserire codice. Stato deriva da `codex login status`. Stesso `CODEX_HOME` viene montato nei Dev Container dei task. Login Codex non è OAuth gestito da Overlord: sessione e refresh restano responsabilità del CLI ufficiale.

## GitHub App

App autentica Overlord come installazione, con permessi per repository selezionati. Nessun access token permanente va nei progetti.

1. In `/setup`, scegliere nome app e, se serve, organizzazione. Premere **Crea GitHub App**. Browser invia manifest a GitHub con permessi **Contents: Read & write** e **Pull requests: Read & write**. Webhook resta disattivato: Linear è trigger principale.
2. Confermare creazione su GitHub. Callback usa codice monouso per ottenere App ID e chiave PEM direttamente dal server GitHub; PEM non passa alla pagina. Overlord verifica app con `GET /app` e salva credenziali con permessi `0600` in `OVERLORD_DATA_DIR/github-app.json`. Per app esistente, modulo App ID + file PEM resta fallback.
3. Premere **Installa app sui repository**. Selezionare repository destinati ai progetti Overlord, poi premere **Verifica accesso repository**. Sono supportati URL `https://github.com/owner/repo.git`, `git@github.com:owner/repo.git` e `ssh://git@github.com/owner/repo.git`.
4. Overlord risolve installazione per repository, firma JWT App e richiede token di installazione. Host usa token per clone e verifica PR in sola lettura. Dev Container riceve token temporaneo per repository tramite stdin; Codex usa `git` e `gh` nel container per commit, push, creazione e modifica PR. Overlord recupera identità `<app-slug>[bot]` e usa relativo indirizzo `ID+<app-slug>[bot]@users.noreply.github.com` come autore e committer Git. URL SSH vengono riscritti a HTTPS durante operazioni Git autenticate.

Se app non è configurata o installata sul repository, task fallisce con errore GitHub. `gh` CLI serve nel Dev Container per creare o modificare PR; riceve token di installazione tramite `GH_TOKEN`, senza login personale. Host richiede `gh` solo per verifica PR. Identità Git dell'agente viene impostata nel container.

GitHub App fornisce token brevi per installazione. Token viene aggiornato all'avvio di ogni run; operazioni GitHub oltre scadenza durante run lungo possono richiedere nuovo run. Overlord al momento non riceve webhook GitHub, quindi non richiede permessi Issues né repository hooks.

## Linear Agent

1. Esporre Overlord tramite URL HTTPS pubblico. Callback OAuth e webhook devono arrivare allo stesso servizio. Un tunnel HTTPS funziona; non è necessario per Codex o GitHub App senza webhook.
2. Inserire URL pubblico e premere **Crea app Linear**. Manifest precompila callback `/linear/callback`, webhook `/linear/webhook` e `AgentSessionEvent`.
3. Copiare Client ID, Client secret e Webhook signing secret dall'app Linear nel modulo `/setup`; premere **Salva app Linear**. File `OVERLORD_DATA_DIR/linear-app.json` usa permessi `0600`; adapter si attiva subito.
4. Premere **Connetti workspace Linear**. Overlord apre OAuth `actor=app` con `state` casuale. Callback scambia code, salva access token e refresh token per organizzazione nel database Linear. Adapter rinnova token prima della scadenza.

Credenziali app Linear si salvano da `/setup` in `linear-app.json`; token di installazione e mapping dei progetti restano in SQLite, separati da core e GitHub.

### Provider, modello ed effort

In `/setup` → **Selezione agente**, Overlord legge modelli visibili tramite `codex app-server` → `model/list` usando login Codex condiviso. Lista manuale, se salvata, sostituisce catalogo automatico. **Usa catalogo Codex e sincronizza** ripristina discovery. Linear riceve label `overlord:provider/codex`, `overlord:model/<nome>` e `overlord:effort/{low,medium,high,xhigh}`. Sync riusa label esistenti; non elimina label. Avviene anche quando si connette workspace Linear e, in background, a ogni riavvio con workspace già connesso. Se sync all'avvio fallisce, riprovare dalla pagina setup. Catalogo modelli appartiene all'integrazione Linear; disponibilità effettiva viene verificata durante run Codex.

Assegnare fino a una label per categoria all'issue. In assenza di label, Codex usa configurazione della recipe o default CLI. Scelta viene salvata nel task e riutilizzata nei follow-up; cambiare label dopo creazione task non modifica sessione esistente. Label multiple o modello non configurato producono errore nella sessione Linear.

## Accesso a `/setup`

Pagina richiede `OVERLORD_API_TOKEN` come Bearer token. Servizio ascolta `127.0.0.1` per default. Se si espone API pubblicamente, usare HTTPS e limitare accesso admin; webhook e callback OAuth restano pubblici. Token admin viene conservato nella `sessionStorage` della scheda aperta.
