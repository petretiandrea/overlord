# Guida a Overlord

Overlord riceve richieste di sviluppo, prepara un ambiente per il repository, esegue un agente e mostra risultati e avanzamento. Puoi avviare un task dalla console o delegare un issue da Linear. Nei commenti di un progetto Linear puoi menzionare Overlord per fare domande sul repository: se serve modificare codice, Overlord passa dalla conversazione a un task.

## Scegli il percorso

| Obiettivo | Percorso |
| --- | --- |
| Installare e collegare servizi | [Primi passi](primi-passi.md) |
| Creare task, usare Linear, seguire risultati | [Usare Overlord](utilizzo.md) |
| Capire componenti, ambienti e sessioni | [Architettura](architettura.md) |

## Concetti essenziali

- **Progetto**: repository Git, branch base e recipe associati a un ID Overlord.
- **Task**: richiesta di lavoro; può contenere più esecuzioni successive.
- **Run**: singola esecuzione dell'agente, iniziale o di follow-up.
- **Workspace**: checkout Git conservato per il task e i follow-up. Task dello stesso issue Linear possono condividere workspace.
- **Ambiente**: Dev Container che contiene dipendenze e strumenti del progetto. Una conversazione preliminare usa invece un computer Docker leggero con clone in sola lettura.

Overlord è oggi orientato a Codex e Linear. Supporto ACP è disponibile come pilot per progetti abilitati; [README principale](../../README.md#ambienti-e-agenti-sperimentali) descrive configurazione avanzata.
