# `overlord.yaml`: recipe v1

> Specifica storica. Runtime corrente usa [Docker diretto](docker-runtime.md); `devcontainer.json` viene tradotto solo per sottoinsieme supportato, senza Dev Container CLI.

## Scopo

File `overlord.yaml` nella root del repository. Descrive ambiente di esecuzione di quel repository. Overlord lo legge dal clone iniziale, valida schema, poi conserva snapshot immutabile per il Task. Modifiche prodotte dall'agente non cambiano recipe dei follow-up.

Se file configurato manca o ha YAML/schema invalido, Overlord usa recipe predefinita: Dev Container basato su `node:24-bookworm-slim`, con Git, GitHub CLI e Codex CLI installati nell'immagine Docker. Layer Docker riutilizzabili evitano installazione per ogni workspace. Nessun check, timeout 90 minuti e retention 48 ore. Config generata resta nella directory del task, fuori dal clone Git. Overlord invia avviso nel thread Linear; recipe invalida non blocca run. Percorsi fuori repository e symlink che escono dal clone continuano a bloccare avvio.

Se `devcontainer up` del progetto fallisce, Overlord registra errore di run e runtime. Follow-up ripuliscono eventuale container incompleto e riprovano stessa recipe. Nessun ambiente alternativo viene avviato; agente non esegue check o pubblicazione dopo errore di setup.

La recipe resta indipendente da Linear. Mapping Linear → progetto, URL Git, credenziali ammesse e concorrenza massima vivono nella configurazione amministrativa di Overlord.

## Forma consigliata: Dev Container

```yaml
version: 1
environment:
  type: devcontainer
  config: .devcontainer/devcontainer.json
agent:
  type: codex
  executable: codex
checks:
  - npm test
limits:
  timeoutMinutes: 90
  retainWorkspaceHours: 48
```

`devcontainer.json` definisce immagine/Dockerfile/Compose, dipendenze, utente, mount e lifecycle commands. `overlord.yaml` definisce selezione dell'ambiente, agente, verifiche e limiti richiesti. Il progetto deve rendere `codex` disponibile nel container; per PR serve anche `gh`. Per esempio, installarli nel Dockerfile o nei comandi di setup del Dev Container, con versioni fissate.

## Estensione proposta: immagine Docker pronta

```yaml
version: 1
environment:
  type: image
  image: ghcr.io/example/backend-agent:1.2.3
  workdir: /workspace
agent:
  type: codex
  executable: codex
checks:
  - npm test
limits:
  timeoutMinutes: 90
  retainWorkspaceHours: 48
```

Overlord monterebbe clone in `workdir` e avvierebbe container dall'immagine. Immagine dovrebbe già contenere tooling del progetto e Codex CLI. Driver `image` resta fuori dal primo schema implementato; definirlo dopo validazione del flusso Dev Container. Nessun terzo DSL Dockerfile in Overlord v1: per build personalizzate usare Dev Container.

## Campi v1

| Campo | Regola |
| --- | --- |
| `version` | Obbligatorio, valore `1`. Versioni sconosciute rifiutate. |
| `environment.type` | `devcontainer` in v1. Schema core accetta nome ambiente; modulo configurato rifiuta valori non supportati prima di avviare il processo. |
| `environment.config` | Percorso relativo al repository, solo per `devcontainer`; niente escape con `..` o symlink esterno. |
| `agent.type` | `codex` nella prima versione. |
| `agent.executable` | Nome/percorso del binario nel container; default `codex`. |
| `checks` | Comandi eseguiti dentro container dopo agente; stringhe interpretate da shell del container. |
| `limits` | Timeout e retention richiesti; configurazione amministrativa può ridurli. |

Niente token, password, ID Linear o repository remote nel file. Chiave GitHub App resta sull'host; token temporaneo del repository viene fornito al container per operazioni Git e PR. Admin configura quali credenziali un progetto può ricevere.

## Ciclo di avvio

1. Overlord risolve Project registrato e clona repository al branch base.
2. Legge `overlord.yaml` dal clone iniziale, valida schema e percorsi, salva snapshot.
3. Crea clone e branch per Task. Avvia `devcontainer up --workspace-folder <clone> --config <config>`. Clone completo nel primo MVP: directory `.git` resta dentro workspace montato, senza mount Git condivisi fuori dal container.
4. Esegue preflight `codex --version` nel container; disponibilità di Git e `gh` resta requisito dell'immagine.
5. Esegue `codex exec --json --sandbox danger-full-access <prompt>` nel container e conserva stream JSONL. Per follow-up usa session ID Codex persistito, se ripresa compatibile.
6. Agente esegue commit, push e creazione/modifica PR nel container secondo policy del progetto. Overlord esegue `checks`, verifica PR in sola lettura e pubblica eventi agli adapter.
7. Conserva container per follow-up fino a retention; poi elimina container e clone. Cancellation interrompe processo agente.

Dev Container CLI documenta `up` e `exec`, ma elenca `stop` e `down` come non implementati: cleanup usa Docker con risorse etichettate da Overlord.

## Sicurezza e credenziali

- Repo e recipe sono input del progetto, non autorizzazione a leggere segreti arbitrari. Overlord applica allowlist per progetto.
- Repository registrato è attendibile: `devcontainer.json` può definire mount host e comandi con accesso Docker. Admin deve revisionarlo prima di registrare progetto; Overlord v1 non interpreta policy sui mount.
- Codex deve chiamare API dall'ambiente di esecuzione. Credenziale fornita solo al processo necessario; non salvata in image, recipe o log. Codice eseguito nel medesimo container può comunque leggerla: per repository non fidati serve proxy credenziali o sandbox più forte.
- Versione Codex CLI e base image fissate per riproducibilità; aggiornamento esplicito.
- Un Task usa snapshot recipe e container associati anche se agente modifica file di configurazione. Follow-up riusa container attivo; se container è perso, fallisce senza ricrearlo da file modificati.

## Fonti

- [Dev Container CLI](https://github.com/devcontainers/cli#readme)
- [Codex CLI non-interactive mode](https://learn.chatgpt.com/docs/non-interactive-mode): `codex exec`, `--json`, sandbox e autenticazione automation.
