# Piattaforma conversazionale

`ConversationCoordinator` serializza turni per chiave opaca, deduplica richieste tramite chiave turno e conserva thread nativo. Adapter fornisce prompt e, quando autorizzati, progetto, repository e branch. Core non dipende da Linear.

Ogni conversazione usa un `Workspace` persistente. Con progetto registrato, checkout Git resta disponibile tra turni. Senza progetto, workspace è vuoto. `CodexConversationAgent` esegue lettura nel runtime base Docker: checkout in sola lettura, output scrivibile e home Codex persistente. Container non riceve socket Docker né token GitHub. Overlord costruisce immagine da `packages/codex/computer/Dockerfile` quando manca.

Skill interna `overlord-runtime-request` permette richiesta strutturata `environmentRequest: { kind: "project-execution", title, description }`. Policy core richiede repository e handoff disponibili. Adapter Linear usa chiave `linear:<organizationId>:<threadId>`, risponde nel commento e, dopo approvazione, crea issue e Agent Session se progetto Linear ha un solo team. Workspace conversazionale viene associato all'issue; `AgentSessionEvent/created` avvia task sullo stesso checkout e riusa la sessione agente. Turni conversazionali e run task nello stesso workspace non si sovrappongono. Campo storico `workspaceRequest` resta leggibile.

Recipe `overlord.yaml` determina runtime di progetto. `project-execution` rifiuta `host-readonly`; immagine o Dockerfile preparano strumenti e dipendenze. Menzioni su issue usano Agent Session Linear nativa.

Runtime base usa root filesystem in sola lettura, capabilities rimosse, `no-new-privileges` e limiti memoria/processi. Codex usa `danger-full-access` dentro container, dato che sandbox Linux annidata non è disponibile. Rete Docker resta abilitata per modello; egress per dominio e audit di singole azioni shell non sono disponibili. Home Codex resta scrivibile tra turni. Docker serve anche anche senza ambiente di progetto.

Workspace senza task scade dopo retention; promozione a task disabilita cleanup conversazionale. Riavvio recupera runtime interrotto e cleanup incompleto. API `GET /workspaces/:id` espone sessioni, runtime ed eventi.
