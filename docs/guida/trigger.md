# Agenti e Regole

**Agenti** definisce nome, istruzioni e modello. Stessa identità compare in Lavori e Regole.
Repository non appartiene all'agente.

**Regole** è unico punto per avvio automatico Linear:

1. Collega organizzazione in Connessioni.
2. Collega GitHub App se agente deve lavorare su codice. Repository mostra catalogo accessibile, senza registrazione obbligatoria.
3. In Regole crea collegamento ingresso → evento → agente → file → ambiente.
4. Abilita risposta Linear se desiderata. Obiettivo viene dalla richiesta e dalle istruzioni agente; PR vengono create tramite tool quando richieste.
5. Limita progetto/team se necessario e salva.

Issue assegnata al bot usa `linear.issue`; menzione in commento di progetto usa `linear.project-comment`.

Alla creazione della sessione Linear, oltre a titolo, descrizione e commenti che Linear manda già, il lavoro riceve
anche cosa sta intorno all'issue: issue padre, sotto-issue (con stato), relazioni (blocca, correlata),
documenti allegati e del progetto, link allegati ed etichette. È testo di contesto, dichiarato come dato e non
come istruzioni, limitato a circa 12.000 caratteri (documenti 3.000 ciascuno, al massimo 25 sotto-issue). Se Linear
non risponde entro 4 secondi o dà errore, il lavoro parte comunque senza questo contesto. Vale solo per il
primo messaggio, non per le risposte successive nella sessione.
Ogni richiesta compatibile accetta entrambi eventi. Ambiti vuoti coprono organizzazione dell'ingresso.
Progetto Linear limita eventi. Spazio file conserva lavoro; agente può aggiungere più repository durante esecuzione.

Progetto prevale su team, poi regola senza ambito. A parità prevale priorità maggiore.
Parità completa blocca avvio: correggi regole e rielabora ingresso da Richieste senza regola.
Agente disattivato non riceve nuovi lavori.

Avvio manuale usa Lavori e scelta esplicita di agente, file e ambiente.
Follow-up continua Work iniziale con impostazioni fissate. Modifiche generali valgono per nuovi lavori.

[Architettura e API](design-v2.md).
