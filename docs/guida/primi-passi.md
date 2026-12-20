# Primi passi

1. Prepara .env e avvia [Docker Compose](../compose.md), oppure installa il chart su [Kubernetes](kubernetes.md).
2. Apri http://127.0.0.1:3000/ e inserisci token amministrativo.
3. In Agenti modifica istruzioni e modello di Agente generale oppure crea profilo.
4. In Lavori descrivi obiettivo, scegli agente e ambiente Codex, poi premi Avvia lavoro. Spazio file viene scelto automaticamente; riferimenti repository sono facoltativi.
5. Per modifiche su codice, collega GitHub App in Connessioni. Repository mostra catalogo accessibile; puoi indicare nomi nella richiesta, senza registrarli.
6. Per Linear, configura app e completa OAuth in Connessioni; poi crea collegamento in Regole Linear.

Richiesta guida risultato: indica quando vuoi analisi, modifiche o PR. Creare PR richiede GitHub App
installata con accesso in scrittura. File appartengono al lavoro e restano dopo arresto ambiente.

## Percorso guidato (consigliato)

Dalla pagina **Configurazione guidata** (o dal riquadro «Per iniziare» in Lavori) quattro passi, una domanda
per schermata:

1. **Motore**: Codex o Claude Code. Se non è collegato lo colleghi lì (Claude: incolli il token).
2. **Agente**: ruolo di partenza (sviluppatore, revisore, personalizzato), nome e istruzioni.
3. **Ambiente**: uno esistente oppure uno nuovo (Node.js, Python o comandi tuoi), con preparazione e
   verifica facoltative.
4. **Prova**: crea tutto e avvia un lavoro che non modifica nulla (presentazione e versioni degli
   strumenti). La prima volta costruisce l'immagine dell'ambiente e può richiedere alcuni minuti.

## Seguire un lavoro

In cima a ogni lavoro c'è una striscia con i passi (richiesta, ambiente, piano approvato, agente,
verifiche, consegna) e una riga che dice cosa serve da te in questo momento: approvare il piano,
correggere una causa e riprovare, controllare un risultato, oppure niente. Se l'ambiente ha una
definizione non più valida, la riga ti dice di correggerlo in Ambienti e premere «Riprova richiesta»: il lavoro riparte con l'ambiente aggiornato.
