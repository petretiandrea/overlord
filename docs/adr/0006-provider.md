# 0006 Provider: un contratto, nessun cablaggio nel core

## Contesto

Linear, GitHub e Slack erano cablati a mano in `src/main.ts` (webhook, publisher dell'outbox, intake).
Aggiungere un servizio voleva dire modificare il composition root e più file, e non c'era un modo
per ricevere eventi da un servizio qualunque senza scrivere codice.

## Decisione

Due livelli, entrambi dentro il confine di fiducia esistente.

1. **Contratto `Provider`** (`src/providers.ts`): un provider dichiara, tutte opzionali,
   - `publishers(host)`: registra i publisher usati dall'outbox (lato uscita);
   - `http(host)`: espone le rotte in ingresso (webhook, OAuth).
     `ProviderHost` offre solo ciò che serve (policy attiva, creazione/prosecuzione di un Work,
     repository, segreti dall'ambiente, mappa dei publisher). `main.ts` registra i provider e non li
     conosce oltre. GitHub, Linear, Slack e le sorgenti webhook sono provider built-in
     (`src/builtin-providers.ts`).
2. **Sorgenti webhook generiche** (`execution.webhooks`, provider `webhooks`): ogni servizio che
   firma il corpo con HMAC-SHA256 si aggiunge per configurazione, senza codice. Una sorgente definisce
   segreto (nome di variabile d'ambiente), header della firma, filtro su percorsi del payload,
   template del compito e chiave di idempotenza.

## Conseguenze

- Il segreto non sta mai in configurazione, database o prompt; un secret mancante e una sorgente
  sconosciuta rispondono entrambi 404.
- Il payload è testo non fidato: il template è scritto dall'amministratore, i valori sostituiti
  vengono troncati e la richiesta dichiara all'agente che sono dati e non istruzioni.
- Una sorgente generica è a senso unico: avvia un Work ma non risponde al servizio. Rispondere
  richiede un provider (livello 1), che porta anche i propri tool e credenziali.
- Un provider è codice del controller, non un plugin caricabile: l'estensione da terzi resta fuori
  scopo finché non si decide un modello di fiducia per il codice esterno.
- Ogni evento di una sorgente generica avvia un nuovo Work: non c'è raggruppamento per risorsa.
