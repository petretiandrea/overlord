# Architettura

```mermaid
flowchart LR
  M[API manuale] --> I[IngestEvent]
  L[Webhook Linear] --> I
  I --> B[Binding e Work]
  B --> DB[(SQLite)]
  DB --> S[Unico ExecutionScheduler]
  S --> W[WorkspaceManager]
  S --> E[ExecutionBackend Docker o SSH]
  S --> R[CodexRuntime]
  S --> O[Outbox Linear e GitHub]
```

Core esagonale: dominio puro, use case e porte in packages/core. Adapter persistono SQLite,
normalizzano Linear, preparano Git/cartella vuota, gestiscono Docker/SSH e invocano Codex.

Agente definisce identità, istruzioni e modello. Binding collega ingresso, evento, agente,
sorgente file, ambiente e policy. Work conserva snapshot iniziale e risorsa esterna stabile.
Session conserva continuità; Execution è singolo tentativo.
File workspace sono durevoli; compute può essere terminato e ricreato.

Unico scheduler gestisce manuale e Linear.
Nessun repository viene dedotto dal contenuto: serve scelta manuale o regola configurata.
Eventi duplicati non producono input duplicati. Lease e vincoli SQLite impediscono esecuzioni concorrenti nello stesso Work.

[Dettagli, migrazione e API](design-v2.md).
