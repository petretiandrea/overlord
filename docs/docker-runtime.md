# Runtime Docker

Recipe `version: 2` seleziona immagine pronta o Dockerfile del repository:

```yaml
version: 2
environment:
  type: docker
  dockerfile: .overlord/Dockerfile
  context: .
  setupScript: .overlord/setup.sh
  teardownScript: .overlord/teardown.sh
agent:
  type: codex
  executable: codex
checks:
  - npm test
limits:
  timeoutMinutes: 90
  retainWorkspaceHours: 48
```

`image: registry.example/team/project:version` sostituisce `dockerfile` e `context`. Immagine deve contenere agente selezionato (`codex` oppure server ACP) e strumenti del progetto. `setupScript` e `teardownScript` sono percorsi relativi al repository. Overlord verifica che restino nel checkout, li copia nel container e li esegue con `sh` in `/workspace`. Non serve bit eseguibile. Copia del teardown resta stabile anche se agente modifica file sorgente. `setupScript` gira una volta alla creazione; `teardownScript` gira prima di `rm`, anche dopo sospensione. Errore nel teardown viene registrato, ma container viene comunque rimosso. Campo `setup: ["npm ci"]` resta disponibile per comandi brevi ed è eseguito dopo `setupScript`. Per build riproducibile, installare dipendenze nel Dockerfile e fissare versioni immagine/agente.

Overlord esegue `docker build`, `run`, `exec`, `start`, `stop`, `rm`; monta checkout in `/workspace` e credenziali limitate al Run. Stato del container resta collegato al Workspace. Follow-up riprende container fermo; retention lo rimuove. Nessuno script della recipe viene eseguito sull'host.

`teardownScript` ha timeout di 30 secondi. Timeout o exit code non zero → evento di errore; Overlord forza rimozione del container. Stato hook viene scritto atomicamente prima di avviare script. All'avvio Overlord cerca hook interrotti: con stato `running`, esito precedente è incerto; non ripete teardown, registra evento `uncertain` e rimuove container. Nuovo avvio crea container nuovo. Chiamate `stop()` simultanee sullo stesso Workspace condividono un solo cleanup. Questo garantisce al massimo un tentativo di teardown per istanza Overlord; script può restare incompleto se processo viene interrotto.

Pagina Workspace mostra eventi setup e teardown: fase `started`, `completed`, `failed` o `uncertain`, durata, exit code ed errore sintetico. Output degli script non viene salvato negli eventi.

Recipe senza file usa Dockerfile incluso in Overlord. Recipe `devcontainer` esistenti restano leggibili tramite traduzione diretta di `image` oppure `build.dockerfile`/`build.context` e `postCreateCommand` stringa. Opzioni Dev Container fuori da questo sottoinsieme falliscono esplicitamente. `@devcontainers/cli` non viene installata né invocata.
