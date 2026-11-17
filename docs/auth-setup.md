# Credenziali

## Codex

Completa login ChatGPT con Codex CLI oppure flusso dispositivo in Integrazioni.
Compose monta CODEX_AUTH_FILE read-only; copia privata aggiornata vive nel volume dati.
Compute riceve solo credenziale Codex necessaria alla propria esecuzione.

## GitHub App

In Integrazioni crea App tramite manifest oppure inserisci App ID e chiave privata PEM.
Installa App sui repository richiesti. Permessi: contents write e pull_requests write.
Chiave privata resta nel controller. Solo processo checkout/push e publisher ricevono token limitato
al repository scelto; agente riceve token strumenti limitato all'esecuzione.
Autore e committer: `<app-slug>[bot]`, email `<bot-user-id>+<app-slug>[bot]@users.noreply.github.com`.
ID utente bot viene letto da GitHub. Push rifiuta nuovi commit con autore o committer diverso.
Lookup identità usa token di installazione autenticato, anche prima della scelta dei repository;
non dipende dal limite API anonimo. Token rimane nel controller.

## Linear

Configura URL pubblico HTTPS, client ID, client secret e webhook secret in Integrazioni.
Manifest usa callback /linear/callback e webhook /linear/webhook.
Completa installazione OAuth con actor=app e scope read, write, app:assignable, app:mentionable.
Credenziali installazione sono associate all'organizzazione; regole vanno create esplicitamente.
Firma HMAC e timestamp del payload vengono verificati prima di registrare consegna.
