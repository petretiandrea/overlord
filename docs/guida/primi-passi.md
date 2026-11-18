# Primi passi

1. Prepara .env e avvia [Docker Compose](../compose.md).
2. Apri http://127.0.0.1:3000/ e inserisci token amministrativo.
3. In Agenti modifica istruzioni e modello di Agente generale oppure crea profilo.
4. In Lavori descrivi obiettivo, scegli agente e ambiente Codex, poi premi Avvia lavoro. Spazio file viene scelto automaticamente; riferimenti repository sono facoltativi.
5. Per modifiche su codice, collega GitHub App in Connessioni. Repository mostra catalogo accessibile; puoi indicare nomi nella richiesta, senza registrarli.
6. Per Linear, configura app e completa OAuth in Connessioni; poi crea collegamento in Regole Linear.

Richiesta guida risultato: indica quando vuoi analisi, modifiche o PR. Creare PR richiede GitHub App
installata con accesso in scrittura. File appartengono al lavoro e restano dopo arresto ambiente.
