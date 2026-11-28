# Roadmap Overlord → livello Devin

Aggiornato: 2026-11-17. Fonte di verità per priorità e avanzamento.
Legenda: `[ ]` da fare · `[~]` in corso · `[x]` fatto · `[!]` bloccato.
Regola: aggiornare questo file a ogni task toccato (stato + nota breve con evidenza).

Obiettivo: agente che riceve task da Linear/UI/GitHub, lavora in sandbox preparata, verifica da solo, apre PR, reagisce a review/CI, con visibilità live e costi sotto controllo.

---

## P0 — Affidabilità e fiducia (blocca uso serio)

### T01 Mettere in sicurezza la riscrittura non committata

- [x] Verificare `git status`, nessun segreto/log (`.tmp-*.log`, `.playwright-mcp/`) da committare
- [x] Aggiornare `.gitignore`
- [x] Commit a fasi logiche (core, adapters, runtime, linear/github, ui, docs, test)
- [x] Pushato direttamente su `main` (scelta utente, niente PR); branch temporanea eliminata
- [ ] Proteggere `main` (opzionale, richiede impostazioni repo)
- Accettazione: working tree pulito, `npm test`, `lint`, `typecheck`, `build` verdi su CI

### T02 Smoke test end-to-end in CI

- [x] Runtime e backend finti (`test/fixtures/engine.ts`, fixture condivisa)
- [x] Scenario HTTP: richiesta → Work → esecuzione → `waiting` (`test/smoke-e2e.test.ts`); consegna a provider non coperta
- [x] Scenario: follow-up fallito → `failed`/`needs_attention` → nuovo input riprende lo stesso Work
- [~] `/health` espone contatori (queued/provisioning/running/unroutable), 503 se un check lancia. Mancano lease e backend raggiungibile
- Accettazione: job CI che fallisce se il flusso base si rompe

### T03 Rilascio sicuro (drain + rollback)

- [x] Drain: `POST /engine/drain|resume`, `/engine/status` con `draining`/`active` (scheduler non reclama nuove esecuzioni; test in smoke-e2e)
- [~] `deploy/release.mjs` (build → drain → swap → health → rollback). Verificato solo con `--dry-run`: nessun rilascio reale eseguito
- [x] Immagine `overlord:${OVERLORD_IMAGE_TAG}` (tag = SHA), `overlord:previous` per rollback, `stop_grace_period: 2m`
- Accettazione: deploy senza intervento manuale e senza interrompere turni attivi

### T04 Regressioni dai recuperi manuali

- [x] `test/recovery.test.ts`: BEAES-16 (base errata → retry; base locale diversa → rifiuto con file conservati) e BEAES-6 (push divergente rifiutato, commit intatti, pubblicazione su nuova branch). Già coperto prima: broker credenziali con checkout `preparing`
- [~] `diagnoseRecovery` (puro, core/domain) → campo `recovery` in `GET /work/:id` → sezione "Gestisci lavoro" nella console con pulsanti per riprova Work e consegna fallita. Checkout incompleto: solo diagnosi. UI non provata in browser
- Accettazione: i casi storici coperti da test; nessun recupero amministrativo manuale ripetibile

### T05 Reconciler per esiti incerti

- [~] `WorkReconciler` (core/application) + `verify()` read-only sui publisher: PR GitHub (propria del Work, aperta o con marker azione) e commento Linear. Delivered → `succeeded` con receipt; assente → rimessa in coda; non verificabile → invariata. Endpoint `POST /work/:id/reconcile`, voce "Verifica stato reale" nella console. Aperto: verifica branch/SHA remoti dei checkout (`publishedHead`)
- [x] Uscita da `needs_attention` con evidenza: il Work torna `waiting` solo se ultima esecuzione `succeeded` e nessuna consegna irrisolta
- [ ] Tracciare scritture dirette (`gh`, MCP Linear) nel Work
- Accettazione: nessun Work bloccato senza azione proposta (non coperto per esecuzioni fallite: serve ancora "Riprova")

---

## P1 — Capacità core

### T06 Secondo AgentRuntime: Claude Code

- [x] `packages/claude` (`ClaudeCodeRuntime`): `claude -p --output-format stream-json`, sessioni native `--resume`, MCP (repo/Linear) via file privato, `gh`/Git con token App, redazione segreti, cancellazione
- [x] Contesto trusted condiviso con Codex (`trustedAgentContext` in core) e helper `gh` spostato in core
- [x] Selezione per agente (`agentSelection.provider: codex|claude`) in API, catalogo e console; credenziale `claude.login`; immagine default con `@anthropic-ai/claude-code`
- [x] Test con CLI finta (`test/claude-runtime.test.ts`); flag CLI controllati con `claude --help`
- [ ] Mai eseguito contro Claude reale: servono `CLAUDE_CODE_OAUTH_TOKEN` o `ANTHROPIC_API_KEY` nel controller e rebuild dell'immagine (`overlord-default:codex-node24` esistente non ha la CLI). Config già persistite vanno aggiornate con `claude.login` in `allowedCredentials`
- Accettazione: stesso Work eseguibile con due runtime (da provare dal vivo)

### T07 Verifica autonoma (test/lint/build)

- [x] Comandi di verifica nel blueprint dell'ambiente (`environments[].blueprint.verify`, doc in `docs/guida/controlli.md`; sostituisce le ricette per repository)
- [x] Tool `run_verification`: Overlord esegue i comandi e registra esito + SHA sul Work (`source: "overlord"`), non auto-dichiarato
- [x] `requireVerification`: PR gestita e push gestito negati senza verifica passata sull'ultimo commit, albero pulito
- [ ] Ciclo di retry automatico guidato da Overlord: oggi l'agente itera da solo chiamando il tool
- [ ] `git push`/`gh pr create` nativi non passano dal gate (solo il blocco token di `requirePlanApproval` li ferma)
- Accettazione: PR gestita solo con verifica passata (`test/recipes.test.ts`); mai provato dal vivo

### T08 Planning con approvazione

- [x] `execution.requirePlanApproval` + tool `request_plan_approval` + `POST /work/:id/approval` + pannello console
- [x] Fino all'approvazione negati push/PR gestiti e token GitHub per Git/gh nativi; rifiuto con nota → nuovo turno
- [ ] Approvazione da Linear (oggi solo console/API) e stato dedicato `awaiting_approval` (usa `approval.status`)
- [ ] Non impedisce modifiche locali nel workspace isolato (governa la pubblicazione)
- Accettazione: pubblicazione bloccata prima dell'approvazione (`test/plan-approval.test.ts`)

### T09 Ambienti preparati per repository

- [x] Ricetta `setup` per repo, eseguita una volta per checkout/revisione comandi dopo `checkout_repository`
- [ ] Immagini derivate/snapshot dopo il setup e default `per_work` per progetti grandi
- [ ] Misura del tempo di avvio prima/dopo
- Accettazione: non raggiunta (manca snapshot e misura)

### T10 Browser nell'ambiente

- [x] Capability `browser` (backend docker), immagine `packages/codex/browser` con `@playwright/mcp` + Chromium, MCP `playwright` in Codex e Claude, errore esplicito se l'immagine non lo ha
- [ ] Immagine mai costruita né provata dal vivo (non nel seed: peso e avvio)
- [ ] Screenshot salvati in `/workspace/.overlord/screenshots` ma non allegati a Work/PR
- Accettazione: non raggiunta (verificato solo cablaggio con test)

---

## P2 — Esperienza e osservabilità

### T11 Visibilità live

- [x] Stream SSE `GET /work/:id/events` (dettaglio completo a ogni cambiamento) usato dalla console con ripiego su polling
- [x] Modifiche in sola lettura: `GET /work/:id/diff` + pannello, solo mentre l'agente lavora
- [ ] Terminale: i runtime emettono solo etichette degli strumenti, non l'output dei comandi (mostrato come attività)
- [ ] Intervento a metà turno: un messaggio viene accodato e letto al turno successivo, non interrompe il turno
- Accettazione: stream e diff testati lato server (`test/live.test.ts`); UI non provata in browser

### T12 Seguire le PR

- [x] Le PR create sono registrate sul Work (`pullRequests`)
- [x] Webhook `/github/webhook` firmato (HMAC): review, commenti inline/issue, check falliti riaprono il Work
- [x] Limite `execution.maxFollowUps` (default 3) per PR; messaggi dei bot ignorati; idempotenza per delivery
- [ ] Non provato con GitHub reale; il manifest della App non abilita ancora il webhook (configurazione manuale, vedi `docs/api.md`)
- [ ] PR aperte fuori da `create_pull_request` (es. `gh pr create` nativo) non sono seguite

### T13 Costi e limiti

- [x] Token, costo (solo Claude) e durata per esecuzione (`usage`), da Claude Code e Codex
- [x] `execution.budget` (token, USD, esecuzioni, minuti) per Work: blocca la nuova esecuzione
- [x] Dashboard «Costi» in console e `GET /usage`
- [ ] Il limite si valuta solo all'avvio di un'esecuzione, non a metà turno; Codex non riporta costo in USD
- [ ] Budget per agente e allarmi non fatti; formato usage di Codex/Claude non verificato su output reale

### T14 Knowledge e playbook

- [x] Note per repository o globali (`/knowledge`), iniettate nel contesto fidato
- [x] Playbook per tipo di task (`execution.playbooks`, regex sulla prima richiesta)
- [x] Memoria cross-Work: strumento `remember_note`, mostrata come indizi non verificati, limiti e rifiuto di segreti evidenti
- [ ] Nessuna pagina in console per le note (solo API); nessuna ricerca semantica o scadenza

### T15 Nuovi canali di ingresso

- [x] GitHub issue: commento `/overlord` o etichetta `overlord`, solo utenti/repository in lista
- [x] Slack: Events API `app_mention`, firma verificata, risposta di presa in carico
- [x] API pubblica documentata in `docs/api.md`
- [ ] Il risultato finale non viene pubblicato su Slack; su GitHub lo riporta l'agente con `gh`
- [ ] Non provato su Slack/GitHub reali; niente comandi slash né Teams/email

---

## P3 — Igiene tecnica

### T16 Spezzare file grandi

- [x] `scheduler.ts` 1007 → ~800 righe: consegna outbox estratta in `outbox.ts`
- [x] `environments.ts`: porte/tipi estratti in `environment-ports.ts`; `main.ts`: preparazione immagini in `images.ts`
- [ ] `ExecutionScheduler.execute` (~360 righe) e la logica di riconciliazione di `EnvironmentService` restano da spezzare
- Verifica: stessa suite (nessun cambio di comportamento)

### T17 Isolamento e sicurezza

- [x] Verificato e documentato lo stato reale in `docs/guida/sicurezza.md` (il backend Docker ha già rootfs in sola lettura, cap-drop, pids/cpu/memoria, rete `none`)
- [ ] Egress con allowlist, limiti disco/I/O, modalità per repository non fidati: non fatti
- [ ] Hardening ACL Windows: non fatto

### T18 Documentazione

- [x] `HANDOFF.md` rimanda a roadmap/design/API/ADR come fonti dello stato; rimossi i riferimenti alla working tree
- [x] Rinominato in `overlord-design-v2.md` (link aggiornati)
- [x] ADR brevi in `docs/adr/` (motore unico, outbox, runtime, segreti, controlli di pubblicazione)
- [ ] `HANDOFF.md` contiene ancora cronologia datata che andrebbe potata

### T19 Test su provider reali

- [x] Suite contrattuale dei publisher (GitHub PR, Linear commento) con remoto finto: retry idempotente, `verify` mai "absent" se il remoto non è leggibile
- [x] Test Docker reali (6, backend e Codex-fixture) eseguiti in locale e aggiunti come job `docker` della CI; restano saltati per default fuori dalla CI
- [ ] Nessun workspace Linear/GitHub di test: niente test contro provider reali; restano saltati i test SSH e Compose (richiedono infrastruttura)

---

## Ordine di esecuzione

1. T01, T02, T18
2. T03, T04, T05
3. T07, T09, T08
4. T06, T10, T12, T11
5. T13, T14, T15, T16, T17, T19

## Registro avanzamento

| Data       | Task                     | Nota                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ---------- | ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 2026-11-17 | —                        | Roadmap creata dall'analisi iniziale                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| 2026-11-17 | T01                      | 6 commit pushati direttamente su `main`. typecheck/lint ok, test 114 pass/5 skip                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| 2026-11-17 | T02                      | Smoke e2e HTTP + fixture condivisa, `/health` con contatori, `typecheck` aggiunto alla CI. 120 test, 115 pass, 5 skip. Aperti: lease/backend in health, consegna provider nello smoke                                                                                                                                                                                                                                                                                                                                |
| 2026-11-17 | T03                      | Drain + `release.mjs` + tag immagini. 121 test, 116 pass. Da provare su un rilascio reale a stato inattivo                                                                                                                                                                                                                                                                                                                                                                                                           |
| 2026-11-17 | T04                      | Test regressione BEAES-6/16, `diagnoseRecovery` + UI recupero. 124 test, 119 pass. UI non provata a mano                                                                                                                                                                                                                                                                                                                                                                                                             |
| 2026-11-17 | T05                      | Reconciler + verify GitHub/Linear + endpoint/UI. 126 test, 121 pass. Mai provato su provider reali                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 2026-11-17 | T06                      | ClaudeCodeRuntime + selezione agente + immagine. 130 test, 125 pass. Non provato su Claude reale                                                                                                                                                                                                                                                                                                                                                                                                                     |
| 2026-11-17 | T07-T10                  | Ricette/verifica/gate, approvazione piano, browser MCP. 135 test, 130 pass. Nulla provato dal vivo; vedi punti aperti per task                                                                                                                                                                                                                                                                                                                                                                                       |
| 2026-11-17 | T11-T15                  | SSE/diff, follow PR via webhook, costi e budget, note/playbook/memoria, canali GitHub issue e Slack, `docs/api.md`. 141 test, 136 pass. Nulla provato su provider reali; vedi punti aperti                                                                                                                                                                                                                                                                                                                           |
| 2026-11-17 | T16-T19                  | Estrazioni (outbox, ports, images), doc sicurezza, ADR, rename, contratti publisher, job CI Docker. Test reali provider non fatti                                                                                                                                                                                                                                                                                                                                                                                    |
| 2026-11-17 | Revisione harness        | Token GitHub minimi/revocati, niente `push_repository`; confine di fiducia Claude Code (verificato con proxy), prompt a strati con stato per turno, playbook come skill. 149 test. Non provato con modelli reali                                                                                                                                                                                                                                                                                                     |
| 2026-11-17 | Ambienti                 | Blueprint → immagine derivata (`execution.blueprints`), env, cache di pacchetti condivisa; verificato con Docker reale. Non fatti: snapshot con repository, servizi, Docker-in-Docker, segreti di progetto, blueprint nel repository. Vedi `docs/guida/ambienti.md`                                                                                                                                                                                                                                                  |
| 2026-11-18 | Provider                 | Contratto `Provider` (uscita/ingresso) con GitHub, Linear, Slack come built-in; sorgenti webhook generiche in `execution.webhooks` (HMAC, filtri, template, idempotenza, anti-replay). ADR 0006, `docs/guida/webhook.md`. Test con HTTP reale su fixture; nessun servizio reale provato. Non fatti: risposta al servizio per sorgenti generiche, raggruppamento per risorsa, trigger pianificati, plugin di terzi, UI                                                                                                |
| 2026-11-18 | Pianificazioni           | `execution.schedules` (cron 5 campi UTC) come provider con `start`; chiave di idempotenza per minuto, nessun recupero degli orari persi. 162 test. Non fatti: fuso orario, recupero dopo spegnimento, UI, esito pubblicato su Slack/Linear                                                                                                                                                                                                                                                                           |
| 2026-11-18 | Risposta al thread       | `reply.post` con destinazione fissata al Work: Slack (thread) e issue GitHub di default, esplicita per webhook/pianificazioni; GitHub idempotente via marker, Slack guarded. 167 test. Mai provato su Slack/GitHub reali; i messaggi di avanzamento non vengono inoltrati, solo il risultato finale                                                                                                                                                                                                                  |
| 2026-11-18 | UI Automazioni           | Pagina Automazioni (provider con stato/URL/attività, webhook, pianificazioni, canali) + `GET/PUT /automation`; `channels`/`webhooks`/`schedules` modificabili a caldo, il resto di `execution` resta a riavvio. 168 test. Interfaccia non provata in un browser (solo typecheck e build)                                                                                                                                                                                                                             |
| 2026-11-18 | Revisione UI             | Navigazione per gruppi (Lavoro, Configurazione, Collegamenti, Avvio automatico), "Ambienti" pagina propria, "Regole Linear", "File dei lavori", "Connessioni" con scheda Claude Code (credenziale salvata 0600, mai restituita), checklist "Per iniziare", descrizioni riscritte. Rimossa la scheda duplicata "File e archivi". 170 test. Interfaccia non provata in un browser                                                                                                                                      |
| 2026-11-18 | Flussi guidati           | Configurazione guidata in 4 passi (motore, agente, ambiente, prova con lavoro non distruttivo) e striscia di avanzamento + "cosa serve da te" in ogni lavoro (`workProgress`, funzione pura testata). Corretto lavoro fallito per `configuration.image` legacy con validazione al salvataggio. 174 test. Interfaccia non provata in un browser; il ruolo "revisore" è solo nelle istruzioni, non imposto                                                                                                             |
| 2026-11-28 | Spawn dell'agente        | Verifica prima dello spawn (`GET /spawn-check`, pannello in Ambienti): definizione, permessi e credenziali, immagine (presente, aggiornata, con git/gh/node e CLI dell'agente), GitHub; tutti i problemi insieme con cosa fare. L'immagine derivata registra la base con cui è nata e si ricostruisce se la base cambia. 175 test pass. Non fatti: blocco automatico dei lavori con verifica fallita, ambiente per repository, avvio a caldo                                                                         |
| 2026-11-28 | Toolchain dal repository | Alla nascita di un lavoro che nomina un repository GitHub (URL nel testo o hint della regola) legge go.mod, package.json, .python-version ecc. con token di sola lettura e aggiunge all'ambiente il preset fisso della toolchain (Go, Python; Node è nella base). Nessun comando preso dal repository; il lavoro conserva l'ambiente esteso; `execution.detectToolchains` per spegnere. 181 test pass. Non fatti: versione Python/Node richiesta, Java/Rust, più repository con versioni diverse della stessa lingua |
| 2026-11-28 | Contesto Linear          | Alla creazione della sessione il lavoro riceve anche issue padre, sotto-issue, relazioni, documenti (issue e progetto), link ed etichette, come testo di contesto dichiarato dato, limitato a ~12.000 caratteri; 4 s di attesa massima, nessun errore blocca l'avvio. 187 test pass. Non fatti: commenti oltre quelli di Linear, risposte successive, controllo di prontezza, piano nella sessione                                                                                                                   |
