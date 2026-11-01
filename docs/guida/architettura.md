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

Overlord gestisce routing, policy, stato e lifecycle. `Workspace` identifica checkout e branch. `Runtime` identifica ambiente di esecuzione associato al workspace; può fermarsi senza perdere checkout. `AgentSession` conserva provider, thread nativo e relazione con task o conversazione. `Run` rappresenta turno; più turni riusano stessa sessione. Più task possono condividere workspace mantenendo sessioni distinte.

## Scelta runtime

Conversazione con repository registrato prepara workspace Git persistente. Turno di lettura usa container base effimero, con checkout montato in sola lettura e home Codex persistente. Conversazione senza repository usa workspace vuoto. Agente può chiedere `project-execution`; Overlord verifica policy e handoff. Richiesta approvata mantiene workspace e apre task. Recipe `overlord.yaml` seleziona runtime di progetto; Dev Container prepara dipendenze tramite `devcontainer.json` ed esegue agente sullo stesso checkout. Runtime base e Dev Container hanno identità e lifecycle distinti, gestiti dallo stesso punto di ingresso `WorkspaceRuntimes`.

Container base usa root filesystem in sola lettura, capabilities rimosse, `no-new-privileges` e limiti di risorse. Niente socket Docker o credenziali GitHub. Rete necessaria al modello resta abilitata. Policy Dev Container rifiuta mount aggiuntivi, privilegi elevati e setup host; accetta solo configurazioni compatibili con confine gestito da Overlord. Credenziali di progetto sono concesse solo durante Run autorizzato.

`OVERLORD_RUNTIME_MODE=remote` richiede Docker TLS e percorsi condivisi identici per workspace e home Codex. Preflight avvia container di prova e verifica accesso ai mount prima del server. Operatore deve predisporre worker, certificati e storage condiviso. Modalità locale resta disponibile per sviluppo.

## Lifecycle

1. Adapter valida ingresso; Coordinator assegna workspace e registra turno.
2. Runtime base o runtime di progetto parte secondo capacità richiesta e recipe.
3. Agent Session produce eventi e risultato; stato runtime resta visibile via API e console.
4. Follow-up riprende workspace e thread. Handoff da commento Linear a issue conserva workspace; sessione task registra sessione conversazionale come parent.
5. Container inattivo viene sospeso; workspace conversazionali senza task scadono dopo retention. Cleanup non rimuove workspace promosso a task.

Riavvio marca runtime conversazionale interrotto come fermo e recupera cleanup rimasto in corso. Run interrotto non viene rieseguito automaticamente. Stato SQLite, checkout e sessioni restano separati.
