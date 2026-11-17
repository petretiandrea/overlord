# 0004 Segreti mai nei prompt né in argv

**Contesto.** Gli agenti eseguono comandi in ambienti che non vanno considerati fidati.
**Scelta.** Le credenziali restano nel controller; l'agente ottiene token a vita breve tramite broker
(GitHub App per repository), passati per variabile d'ambiente o file privato, mai in argv. L'output è
redatto. Credenziali consentite solo se elencate in `allowedCredentials`. Le istruzioni fidate
vengono solo da configurazione amministrativa, mai da issue o repository.
**Conseguenze.** Il broker può negare i token (es. approvazione piano pendente).
