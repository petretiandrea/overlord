# Handoff per agente subentrante

Aggiornato: 17 novembre 2026. Repository: `E:\Projects\overlord`.
Documento operativo per continuare lavoro sul progetto; non è guida utente.

## Leggere prima di agire

1. Leggi questo documento e istruzioni `AGENTS.md` fornite nella sessione.
2. Controlla `git status --short`. Il lavoro è committato su `main` (nessun PR: si pusha direttamente). Non fare reset, clean o ripristino massivo.
3. Leggi [design originale](overlord-design-v2.md) e [stato implementato](docs/guida/design-v2.md).
4. Verifica stato Compose prima di modificare servizi o avviare nuovi turni.
5. Segui nuova richiesta utente. Le funzionalità descritte qui sono già implementate; non ripartire dal vecchio design né ripetere recuperi di pubblicazione.

**Fonti dello stato corrente** (questo file non lo duplica): [roadmap e avanzamento](docs/roadmap-tasks.md), [stato implementato](docs/guida/design-v2.md), [API](docs/api.md), [decisioni](docs/adr/README.md). Le sezioni sotto sono preferenze, vincoli operativi e cronologia: in caso di conflitto vincono quei documenti e il codice.

## Preferenze e decisioni dell'utente

- Risposte in italiano, molto concise. Azione ed evidenza prima delle spiegazioni.
- Proseguire autonomamente sulle attività autorizzate; evitare richieste di conferma ripetute.
- Applicazione sempre utilizzabile via Docker Compose.
- Unico motore per lavori manuali e Linear. Non reintrodurre routing, cataloghi agenti o consegne paralleli.
- Progetto nuovo: niente migrazioni o strati di retrocompatibilità con vecchio motore.
- Agente e workspace non sono legati a un repository. Ogni Work può usare zero, uno o più repository.
- Agente deve poter completare azioni richieste tramite tool, senza rispondere «aspetta Overlord/outbox».
- Identità Git dei nuovi commit: GitHub App, non utente umano o identità generica.
- Non avviare AI reale o scritture provider per test ordinari. Recuperi di produzione sono operazioni distinte, da motivare e verificare.
- Non riavviare controller durante esecuzioni attive. Non usare `docker compose down -v` sui dati esistenti.

Workflow globale richiesto dall'utente: `development-orchestrator` per routing, handoff e operazioni Linear; skill specializzate per fasi già definite. Skill globali sotto directory Codex dell'utente. Non avviare subagenti senza istruzione applicabile che autorizzi delega.

## Stato e verifiche: distinguere date

**Ultimo rilascio verificato: 14 novembre 2026.**

- Feature più recente: link `Apri Overlord` nelle Agent Session Linear.
- Compose ricreato solo dopo conclusione del turno BEAES-1; container risultava healthy.
- Health HTTP 200; pagina pubblica del Work HTTP 200.
- Link verificato tramite API Linear, senza duplicati.
- Suite: 119 test totali, 114 passati, 5 integrazioni saltate. Build/typecheck e lint passati.
- Evidenze locali: `.tmp-linear-session-links-tests.log`, `.tmp-linear-session-links-lint.log`, `.tmp-linear-session-links-build.log`. Sono log di sessione, non documentazione canonica.

**Controllo del 17 novembre 2026:** Docker non raggiungibile. Errore:

```text
failed to connect to the docker API at npipe:////./pipe/dockerDesktopLinuxEngine; check if the path is correct and if the daemon is running: open //./pipe/dockerDesktopLinuxEngine: The system cannot find the file specified.
```

Stato live di servizi, Work, PR e CI non aggiornato in questa data. Non dichiarare servizio attualmente sano sulla sola base del rilascio precedente. Docker Desktop non è stato avviato per preparare questo documento.

## Architettura attuale

```text
UI / API manuale / webhook Linear
  → normalizzazione TriggerEvent e inbox durevole
  → routing Binding e Work stabile
  → scheduler, lease, input serializzati per Work
  → workspace durevole + compute Docker/SSH
  → runtime Codex + tool GitHub/Linear
  → risultati e consegne alla sorgente
```

- Work Linear identificato da organizzazione/integrazione + risorsa esterna. Nuove Agent Session della stessa issue continuano stesso Work.
- Route e versione agente sono fissate al Work. Modifiche a regole o agente valgono per lavori nuovi.
- Workspace conserva file; ambiente è compute temporaneo/riutilizzabile. Modalità `per_execution`, `per_work`, `persistent`.
- Handle Codex riusato solo quando valido e compatibile con ambiente; altrimenti contesto ricostruito da input e risultati.
- Lease perso dopo invocazione con esito incerto non autorizza rilancio cieco del modello.
- Catalogo agenti unico; eliminato selettore «Consegna predefinita». Obiettivo e azioni dipendono dalla richiesta.

### Persistenza e configurazione

| Percorso nel controller | Contenuto |
| --- | --- |
| `/overlord/data/execution.db` | Work, input, esecuzioni, lease, outbox, catalogo agenti, ambienti e workspace |
| `/overlord/data/state.db` | OAuth, inbox Linear, associazioni sessione/issue e ledger consegne |
| `/overlord/data/orchestration.json` | Configurazione attiva |
| `/overlord/data/v2-workspaces/<hash>/files` | File durevoli del Work |
| `/overlord/data/v2-archives/<hash>` | Archivi workspace |

`deploy/orchestration.json` è seed copiato solo al primo avvio. Modificarlo non aggiorna configurazione già persistita. Permessi e runtime/backend richiedono restart; regole/cataloghi modificabili dalla console secondo rispettivi vincoli.

## Fix già implementati: non rifarli

### Ripresa e progressi

- Nuovo messaggio nella stessa conversazione riprende Work `completed`, `canceled`, `failed` o `needs_attention`.
- Corretto messaggio che chiamava «chiuso» un Work in `needs_attention` e impediva ripresa anche da nuova sessione.
- Consegne precedenti alla chiusura e webhook duplicati non riaprono lavoro.
- Retry esplicito accorpa input fallito e nuove istruzioni fino all'ultimo watermark, evitando due esecuzioni successive dello stesso tentativo.
- Fallimento definitivo/timeout accoda una notifica Linear `error`, quando risposta abilitata. Retry intermedi non inviano errori ripetuti.
- Runtime conserva causa strutturata di `turn.failed`/`error`, con redazione dei segreti conosciuti.
- Messaggi pubblici intermedi e stato strumenti persistono sul Work. Linear riceve aggiornamenti `thought`, risposta finale `response`.
- Ragionamento interno e argomenti/output grezzi degli strumenti non vengono inoltrati come progressi.

### Linear MCP ufficiale

- Runtime espone server MCP `linear` attraverso proxy `/execution-linear`.
- Proxy usa OAuth della App per organizzazione del Work; token App resta nel controller. Grant temporaneo identifica esecuzione attiva.
- Catalogo ufficiale permette ricerca, creazione e modifica di issue/progetti/commenti; rimosso vecchio set limitato alla sola issue corrente.
- `linear.read` abilita connessione. Scritture richiedono `linear.write` e azione `linear.mcp`; altrimenti endpoint ufficiale readonly.
- Proxy gestisce JSON/streaming e isolamento sessioni. Non ripete automaticamente scritture con esito incerto.

### GitHub App, Git e gh

- Bot osservato: `overlordagent[bot]`.
- Email osservata: `345999177+overlordagent[bot]@users.noreply.github.com`.
- Lookup identità bot autenticato tramite installazione App: precedente lookup anonimo poteva restituire 403 e impedire avvio Codex.
- Runtime inietta autore e committer bot per nuovi commit.
- `gh` e Git HTTPS nativi usano token App temporanei per singolo repository, ottenuti da `/execution-github-credentials`.
- Broker richiede esecuzione attiva e repository selezionato/autorizzato nel Work. **Non richiede checkout `ready`**: stato `preparing` non deve impedire recupero di clone fallito.
- Permessi: azione `github.cli`, credenziali `github.write` e `repository.write`.
- Da checkout: normali `git push` e `gh pr create`. Fuori checkout: `GH_REPO=owner/repository`.
- Chiave privata App e token amministrativo restano nel controller. Token installazione non viene salvato dagli helper su disco.
- Push gestito valida commit locali escludendo snapshot iniziale e storico della base upstream aggiornata.
- Branch remota divergente restituisce errore esplicito `non-fast-forward`; non risolvere con force-push non autorizzato. Pubblicare su nuova branch con Git nativo.
- `checkout_repository.ref` è **branch base upstream esistente**, non nuova branch da creare. Ometterlo usa default.
- Preparazione fallita senza base registrata è ritentabile con `ref` corretto. File esistenti vengono conservati; checkout pronto mantiene base fissata.

Le scritture native `gh` e quelle MCP Linear sono dirette al provider: non presumere che passino tutte dall'outbox o aggiornino automaticamente metadati del checkout gestito. Confermare SHA/URL reali prima di dichiarare pubblicazione.

### Link Apri Overlord

- `LinearClient.addSessionExternalUrl` conserva altri link con `addedExternalUrls`; legge stato provider per evitare duplicati.
- `LinearAdapter.linkExecutionSession` deriva origine pubblica dalla callback configurata, verifica organizzazione e genera `/app/dashboard?work=<id>`.
- Intake aggiunge link dopo routing. Errore del collegamento viene ritentato dall'inbox; deduplica dell'evento impedisce nuovi input/turni.
- Sessioni nuove e successivi follow-up ricevono link. Stop e richieste non instradate non lo aggiungono.
- Nessun token nell'URL. Accesso segue autenticazione abituale della console.
- Non confondere questa integrazione esterna con Coding Sessions native ospitate da Linear. Non è stata implementata sostituzione del sandbox Linear con Overlord.

## File da conoscere

| Area | File |
| --- | --- |
| Composition root | `src/main.ts` |
| Intake e conversazione | `src/unified-work.ts`, `src/unified-linear.ts` |
| Scheduler e ripresa | `packages/core/src/application/scheduler.ts`, `ingest.ts` |
| Repository del Work | `packages/core/src/application/repositories.ts` |
| Persistenza | `packages/core/src/adapters/sqlite-*.ts`, `directory-workspaces.ts` |
| Git gestito | `packages/core/src/adapters/git-checkouts.ts` |
| Runtime e autenticazione CLI | `packages/codex/src/runtime.ts`, `github-access.ts` |
| Grant e tool | `src/repository-tools.ts`, `src/work-tools.ts`, `src/linear-mcp.ts` |
| GitHub App | `packages/github/src/auth.ts` |
| Linear | `packages/linear/src/client.ts`, `adapter.ts`, `managed.ts`, `execution-publisher.ts` |
| UI Work | `ui/src/pages/Activity.tsx`, `WorkDetail.tsx` |

Test rilevanti: `single-engine.test.ts`, `execution-runtime-v3.test.ts`, `execution-scheduler-v3.test.ts`, `execution-outbox-v3.test.ts`, `repository-tools.test.ts`, `git-checkouts.test.ts`, `github-access.test.ts`, `linear-work-tools.test.ts`, `linear-http.test.ts` sotto `test/`.

## Casi reali e recuperi effettuati

Stati seguenti sono storici; verificare provider prima di nuove azioni.

| Issue | Work ID | Esito osservato |
| --- | --- | --- |
| BEAES-1 | `efdb080a-2433-473d-8883-c13ba7e82ed0` | Link Apri Overlord verificato il 14/11. Turno attivo lasciato terminare prima del rilascio. |
| BEAES-6 | `9fdc5e39-d74b-4cd3-ade5-17e21b2e2f13` | Recuperati commit `61efd4f` e `1c31a2e` su nuova branch; risultato registrato in Work e Linear. |
| BEAES-14 | `d5acd170-e5e1-4634-87ac-434fd399dc6e` | Richiesta creazione issue aveva rivelato limite dei vecchi tool Linear; risolto con MCP ufficiale. |
| BEAES-16 | `3eb8a469-50f2-4466-b19e-7e116124b685` | Recuperato commit `8ecb161`; aperta PR #168 in bozza e collegata a Linear. |

- BEAES-6: [branch pubblicata](https://github.com/beaesthetic/beaesthetic-backend/tree/overlord/beaes-6-dependabot-go-tidy-1c31a2e), SHA verificato `1c31a2e4e681253281ceeaa5b808c1681752afe1`. In quel recupero utente aveva chiesto solo branch: **nessuna PR aperta**. PR #116 è riferimento storico, non nuova PR del recupero.
- BEAES-16: [PR #168](https://github.com/beaesthetic/beaesthetic-backend/pull/168), SHA verificato `8ecb161cfdcc94cd02b0073ad90a07a3011e02a1`. Modifica 16 prefissi Dependabot da `chore(scope)` a `fix(scope)` per Release Please. Stato corrente PR/CI non verificato il 17/11.
- BEAES-16 aveva clone manuale in `/workspace/beaesthetic-backend` dopo fallimento checkout gestito. Non presumere che tutte le modifiche siano esclusivamente sotto `repos/`.
- I recuperi amministrativi hanno aggiornato piano e consegne con evidenze reali; non sono stati creati report di test fittizi o riavviati agenti per simulare successo.

## Ripartenza operativa

Ambiente host: Windows, PowerShell, Node >=22. Runtime immagine corrente usa Node 24 e Codex CLI `0.164.0` nel Dockerfile. Per dettagli seguire [Compose](docs/compose.md).

```powershell
git status --short
docker version
docker compose ps
docker compose logs --tail 100 overlord
```

Quando Docker è disponibile, verificare tramite API autenticata almeno:

- `GET /health`: salute servizio.
- `GET /engine/status`: stato motore.
- `GET /orchestration/executions`: nessuna esecuzione `queued`, `provisioning` o `running` prima di restart.
- `GET /work/<id>`: input, esecuzioni, ultimo errore, progressi e outbox.

Console locale: `http://127.0.0.1:3000/`. Host pubblico osservato: `https://overlord.sbriccohouse.org`.
Credenziali in configurazione/volumi esistenti: non stamparle, non copiarle nel documento e non inserirle nei link.

Verifiche locali ordinarie:

```powershell
npm test
npm run lint
npm run typecheck
```

Test ordinari usano provider finti. Integrazioni Docker/SSH richiedono flag espliciti; non abilitarle indiscriminatamente.
Su questa macchina sandbox può bloccare spawn Node o accesso Docker: usare escalation prevista dagli strumenti, senza aggirarla.

Rilascio autorizzato, **solo a stato inattivo verificato**:

```powershell
docker compose build overlord
docker compose up -d --wait --wait-timeout 900 overlord
```

Durante sessione precedente, build rediretta su log talvolta riportava exit 1 nello strumento pur terminando con `Image overlord-overlord Built`. In quel caso controllare log e artefatto, poi health: non ignorare errori autentici.

## Checklist per prossimo agente

1. Non usare riepiloghi storici come diagnosi attuale: leggere ultimo errore e stato provider.
2. In caso di push bloccato: controllare checkout effettivo, modifiche, identità commit, base, divergenza remota, grant e permessi. Non confondere 403 del broker Overlord con rifiuto GitHub.
3. Prima di riprovare scritture, verificare se branch/PR/issue esiste già. Mai creare duplicati o riscrivere storia per aggirare un errore.
4. Rispettare ultima istruzione della specifica issue: «pubblica branch, PR la apro io» prevale su precedente richiesta PR.
5. Conservare working tree e volumi. Nessun ripristino di file legacy cancellati per rendere verde una vecchia suite.
6. Modificare solo quanto richiesto dalla prossima attività. Al termine riportare cosa è stato cambiato, verifiche reali e cosa resta non verificato.
