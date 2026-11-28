# Ambienti

Un ambiente docker si definisce in **un solo modo**: il suo `blueprint`, dentro la voce
`environments` di `orchestration.json` (o dalla console, pagina Regole → Ambienti). Il blueprint riunisce
toolchain, setup, verifica e limiti. Non esistono più immagini indicate a mano né ricette per repository.

```json
"environments": [
  {
    "id": "py",
    "backend": "docker",
    "capabilities": ["exec"],
    "network": "egress",
    "configuration": { "user": "1000:1000" },
    "blueprint": {
      "base": "python:3.13-bookworm",
      "initialize": ["apt-get update && apt-get install -y git gh nodejs npm", "pip install uv"],
      "setup": ["uv sync"],
      "verify": ["uv run ruff check .", "uv run pytest"],
      "env": { "PYTHONUNBUFFERED": "1" },
      "cache": true,
      "cpus": "2",
      "memory": "4g"
    }
  }
]
```

| Campo            | Quando agisce      | Significato                                                                                                                                                             |
| ---------------- | ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `base`           | build              | Immagine di partenza, qualsiasi toolchain. Deve avere `git`, `gh`, `node` e la CLI dell'agente. Il seed usa `overlord-default:codex-node24` (preparata da Compose).     |
| `initialize`     | build, una volta   | Comandi di shell come root con rete (runtime, pacchetti di sistema). Mai in sessione.                                                                                   |
| `setup`          | per checkout       | Eseguito una volta per checkout e revisione dei comandi, subito dopo `checkout_repository`. L'esito è nella risposta; non blocca l'agente.                              |
| `verify`         | `run_verification` | Eseguita da Overlord, risultato e SHA registrati sul Work. Con `execution.requireVerification` le PR sono negate finché tutti i comandi non passano sull'ultimo commit. |
| `env`            | ogni comando       | Variabili non segrete.                                                                                                                                                  |
| `cache`          | ogni comando       | Volume persistente su `/cache` con npm, pnpm, yarn, pip, uv, go, cargo, gradle e maven già puntati lì.                                                                  |
| `timeoutMs`      | setup/verify       | Timeout per comando (default 600000).                                                                                                                                   |
| `cpus`, `memory` | runtime            | Limiti del container (default 2 e 4g).                                                                                                                                  |
| `maxAgeHours`    | avvio              | Ricostruisce l'immagine se più vecchia (default 168).                                                                                                                   |

Il browser non è un'immagine a parte: un ambiente con `capabilities: ["exec", "browser"]` deve
installarlo nel proprio `initialize`, per esempio
`npm install -g @playwright/mcp && npx --yes playwright install --with-deps chromium` con
`PLAYWRIGHT_BROWSERS_PATH=/opt/playwright` in `env`. Senza `playwright-mcp` l'esecuzione fallisce con
`unsupported_capability`.

## Come diventa un'immagine

- L'immagine è **derivata e content-addressed**: `overlord-blueprint:<hash>` del Dockerfile generato da
  `base` e `initialize`. Cambiare solo `setup`, `verify`, `env` o `cache` non ricostruisce nulla.
- All'avvio Overlord prepara le immagini di tutti gli ambienti (e rifà quelle più vecchie di
  `maxAgeHours`). Se aggiungi o modifichi un ambiente a caldo, la prima esecuzione la costruisce: la
  build è condivisa e continua anche se quell'allocazione va in timeout, quindi il tentativo
  successivo la trova pronta.
- Funziona anche sui backend SSH con docker remoto: il Dockerfile viaggia su stdin, senza contesto.

## Verifica prima dello spawn

In **Ambienti**, aprendo un ambiente Docker, «Verifica ambiente» risponde a «un agente può partire
qui?» senza avviare nulla. Controlla insieme: definizione (blueprint valido), permessi e credenziali
degli agenti attivi (`claude.login`/`codex.login` e l'accesso collegato), immagine (costruita,
aggiornata rispetto alla base, con `git`, `gh`, `node` e il programma dell'agente) e GitHub. Ogni
problema ha la sua frase e cosa fare; GitHub mancante è un avviso, non un blocco. Se l'immagine non
c'è, «Costruisci immagine» la prepara in background. Stessa risposta da API:
`GET /spawn-check?environmentId=…&agentId=…`.

L'immagine derivata registra l'identità della base da cui è nata: se la base viene ricostruita, la
prima esecuzione (o la verifica) lo rileva e ricostruisce anche quella derivata.

## Un ambiente, una toolchain

`setup` e `verify` valgono per **ogni** repository del lavoro. Repository con comandi diversi vanno su
ambienti diversi (e regole diverse). Non c'è un livello organizzazione/repository come in Devin.

## Toolchain rilevata dal repository

Quando nasce un lavoro che nomina un repository GitHub (un URL nel testo, o un «repository di
riferimento» nella regola), Overlord legge pochi file di versione con un token di sola lettura della
App e aggiunge all'ambiente i passi di installazione della toolchain trovata:

| File                                                    | Toolchain | Cosa viene aggiunto                                                                         |
| ------------------------------------------------------- | --------- | ------------------------------------------------------------------------------------------- |
| `go.mod`, `.go-version`                                 | Go        | Go 1.24 in `/usr/local`; un `go.mod` più recente è servito dal download automatico di Go    |
| `package.json`, `.nvmrc`, `.node-version`               | Node      | niente: Node 24 è già nell'immagine di base                                                 |
| `.python-version`, `pyproject.toml`, `requirements.txt` | Python    | `python3`, `pip`, `venv` di Debian (la versione richiesta è letta ma non ancora rispettata) |

Il contenuto del repository sceglie solo **uno dei preset fissi**: nessun comando viene mai preso dal
repository. Il lavoro conserva l'ambiente così esteso, quindi l'immagine è quella che gli serve
(diventa un'immagine nuova, costruita al primo lavoro) e un lavoro già nato non cambia. Un
repository non visibile alla App, un errore o più di 10 secondi non aggiungono nulla. Si spegne con
`execution.detectToolchains: false`. Se l'ambiente installa già la toolchain a mano, i passi non
vengono duplicati solo se identici ai preset.

## Cache condivisa: rischio

Il volume `/cache` è condiviso tra i lavori che usano la stessa immagine. Una cache avvelenata da un
repository ostile può essere letta da un altro. Usa blueprint (e quindi cache) distinti per
repository con fiducia diversa, oppure `cache: false`.

## Confronto con Devin

| Devin                                        | Overlord                                                                            |
| -------------------------------------------- | ----------------------------------------------------------------------------------- |
| Blueprint, build, snapshot                   | `blueprint`, build, immagine `overlord-blueprint:<hash>`                            |
| `initialize`                                 | `initialize`                                                                        |
| `maintenance`                                | `setup`                                                                             |
| `knowledge` (riferimenti, non eseguiti)      | note per repository e playbook/skill; `verify` è invece **eseguito** da Overlord    |
| Livelli enterprise/organizzazione/repository | un livello: l'ambiente                                                              |
| Snapshot con repository e dipendenze dentro  | non fatto: i repository si clonano a ogni lavoro, la cache accorcia l'installazione |
| Segreti cifrati                              | non fatto                                                                           |

## Non fatto

Snapshot con repository già dentro, servizi di appoggio (database, code), Docker dentro l'ambiente,
segreti di progetto, blueprint dentro il repository (contenuto non fidato: servirebbe approvazione),
più livelli e build differenziali.
