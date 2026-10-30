# Piattaforma conversazionale

`ConversationCoordinator` in `packages/core` conserva il thread dell'agente tramite chiave di sessione opaca, serializza i turni e deduplica le richieste con una chiave opzionale. Un adapter fornisce testo e, se noto, repository e branch. Il core non conosce Linear o altri ingressi.

`CodexConversationAgent` esegue un turno con skill configurate in `CODEX_HOME`, senza Dev Container. Clona temporaneamente il repository quando disponibile, rimuove le credenziali GitHub dall'ambiente Codex e usa sandbox `read-only`. Senza repository può comunque rispondere. Il risultato contiene risposta e, facoltativamente, `workspaceRequest` con titolo e descrizione. Un adapter decide come soddisfare la richiesta di workspace e quali risposte pubblicare.

L'adapter Linear usa la chiave `linear:<organizationId>:<threadId>` per i commenti di progetto. Risponde nello stesso thread; per una `workspaceRequest` crea un issue nel progetto e una Agent Session sull'issue. Il webhook `AgentSessionEvent` avvia il normale task nel Dev Container. Menzioni su issue continuano a usare la Agent Session nativa.

La sandbox di Codex limita scritture nel turno conversazionale. Questo percorso esegue comunque Codex sull'host e richiede una policy host appropriata per repository non fidati. Skill e prompt non costituiscono un confine di sicurezza. Il passaggio a un worker isolato può mantenere le stesse interfacce `ConversationAgent` e `ConversationPlatform`.
