# Usare Overlord

Avvia servizi con [Compose](../compose.md). Apri http://127.0.0.1:3000/ e inserisci token amministrativo.

## Avvio manuale

In Agenti configura istruzioni e modello. In Lavori descrivi richiesta e scegli:

- Agente: istruzioni e modello riutilizzabili.
- Spazio file: storage persistente, indipendente dai repository. Configurazione disponibile in File dei lavori.
- Repository di riferimento: facoltativi, anche più di uno. Agente cerca nel catalogo GitHub App e aggiunge checkout durante lavoro.
- Ambiente: immagine e backend con strumenti necessari.

Premi Avvia lavoro. Nuovo Work compare nello stesso elenco delle richieste Linear.
Repository e spazio file sono opzioni facoltative; storage compatibile viene scelto automaticamente.
Non serve scegliere tipo di consegna: indica nella richiesta analisi, modifiche, PR o aggiornamenti desiderati.
Nessuna pianificazione futura o ricorrenza è disponibile.

Seleziona lavoro per conversazione, piano, verifiche e link confermati. Piano viene aggiornato dall’agente per attività a più passaggi;
verifiche mostrano controlli registrati con comando ed esito. Assenza di verifiche non indica superamento.
Continua conversazione invia messaggio nello stesso contesto. Durante esecuzione viene accodato per prossimo turno.
Gestisci lavoro permette riprova dopo errore, chiusura o interruzione. Riapri lavoro mantiene file e conversazione.

## Linear

Configura connessione in Connessioni e collegamento evento/agente/file/ambiente in Regole Linear.
Issue delegata al bot o menzione nei commenti progetto produce Work nello stesso motore.
Più sessioni della stessa issue riprendono stesso Work.
Nessuna regola o regole ambigue: nessun agente parte; richiesta compare in Regole Linear per correzione e rielaborazione.

## File e ambienti

File dei lavori mostra le cartelle dei lavori: più lavori producono più cartelle.
Disponibili mostra file pronti, Archiviati mostra file conservati, Tutti unisce entrambe categorie.
Arrestare ambiente non elimina file. Archivio viene ripristinato quando lavoro riparte.
Definizioni e ambienti in esecuzione sono nella pagina Ambienti.
