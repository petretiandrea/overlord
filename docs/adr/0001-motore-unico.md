# 0001 Motore unico ed esagonale

**Contesto.** Lavori manuali e Linear usavano percorsi di routing e consegna paralleli.
**Scelta.** Un solo motore (`Work` → `ScheduledExecution`) in `packages/core` con dominio e casi d'uso
senza dipendenze esterne; adapter (SQLite, Docker, SSH, Codex, Claude, GitHub, Linear) alle porte.
Composizione solo in `src/main.ts`.
**Conseguenze.** Un nuovo canale o runtime è un adapter, non una modifica al motore. Nessuna
migrazione né retrocompatibilità con il vecchio motore.
