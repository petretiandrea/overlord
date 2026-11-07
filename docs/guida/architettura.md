# Architettura

## Modello

```mermaid
flowchart LR
  L[Linear / API / Console] --> C[Coordinator]
  C --> DB[(SQLite)]
  C --> W[Workspace Git persistente]
  W --> R[Runtime]
  R --> S[Agent Session]
  C --> G[GitHub App]
```

Overlord gestisce routing, policy, stato e lifecycle. `Workspace` identifica checkout e branch. `Runtime` identifica ambiente di esecuzione associato al workspace; può fermarsi senza perdere checkout. `AgentSession` conserva provider e thread nativo del workspace. `Run` rappresenta turno; task diversi nello stesso workspace riusano la stessa sessione. Cambio provider azzera il thread nativo. Run nello stesso workspace sono serializzati.

Ingressi API e Linear consegnano al coordinator un `WorkRequest`: progetto, prompt, identità della sorgente, delivery idempotente, selezione agente e hint workspace. Linear verifica webhook, gestisce Agent Session, risolve repository e prepara contesto issue prima di costruire richiesta. Core non interpreta payload Linear; `Coordinator.submitWork` crea task e workspace usando stesso percorso per ogni sorgente. Stop, scelta repository pendente e follow-up restano nel protocollo Linear e chiamano operazioni core dedicate.

## Scelta runtime

Ogni conversazione prepara workspace persistente e scrivibile nel container base. Repository registrato può fornire checkout iniziale; repository ulteriori si collegano tramite GitHub App e tool `attach_repository`. Agente usa Git e `gh` con credenziali temporanee per repository. Se servono dipendenze della recipe, agente chiede `project-execution`; Overlord verifica policy e handoff. Richiesta approvata mantiene workspace e apre task. Recipe `overlord.yaml` seleziona runtime con immagine o Dockerfile e prepara dipendenze. Runtime base e Docker della recipe hanno lifecycle distinti, gestiti dallo stesso punto di ingresso `WorkspaceRuntimes`.

Container base usa root filesystem in sola lettura e mount workspace scrivibile, capabilities rimosse, `no-new-privileges` e limiti di risorse. Niente socket Docker. Credenziali GitHub App temporanee sono concesse ai repository collegati nel workspace. Rete necessaria al modello resta abilitata. Policy Docker rifiuta mount aggiuntivi, privilegi elevati e setup host; accetta solo configurazioni compatibili con confine gestito da Overlord.

`OVERLORD_RUNTIME_MODE=remote` richiede Docker TLS e percorsi condivisi identici per workspace e home Codex. Preflight avvia container di prova e verifica accesso ai mount prima del server. Operatore deve predisporre worker, certificati e storage condiviso. Modalità locale resta disponibile per sviluppo.

## Lifecycle

1. Adapter valida ingresso; Coordinator assegna workspace e registra turno.
2. Runtime base o runtime di progetto parte secondo capacità richiesta e recipe.
3. Agent Session produce eventi e risultato; stato runtime resta visibile via API e console.
4. Follow-up riprende workspace e thread. Handoff da commento Linear a issue conserva workspace e sessione; commento e issue restano eventi sorgente distinti.
5. Container inattivo viene sospeso; workspace conversazionali senza task scadono dopo retention. Cleanup non rimuove workspace promosso a task.

Riavvio marca runtime conversazionale interrotto come non verificato e recupera cleanup rimasto in corso. Webhook ancora pendente può riagganciarsi al Run Docker e riprodurre eventi mancanti. Stato SQLite, checkout e sessioni restano separati.
