# Ambienti e blueprint

Un **blueprint** è la toolchain di un ambiente docker, definita dall'amministratore in
`execution.blueprints` e scelta da un ambiente con `configuration.blueprint`. Overlord lo traduce in
un'immagine derivata (come un Dockerfile: blueprint → build → immagine) e ogni esecuzione parte da
quella immagine.

```json
"execution": {
  "blueprints": {
    "python": {
      "base": "python:3.13-bookworm",
      "initialize": ["apt-get update && apt-get install -y git gh", "pip install uv"],
      "env": { "PYTHONUNBUFFERED": "1" },
      "cache": true,
      "maxAgeHours": 168
    }
  }
},
"environments": [
  { "id": "py", "backend": "docker", "capabilities": ["exec"],
    "configuration": { "blueprint": "python" } }
]
```

- **`base`**: qualsiasi immagine (Python, Go, Java...). Deve contenere ciò che serve all'agente scelto:
  `git`, `gh`, `node` e la CLI dell'agente (`codex` o `claude`). Parti da `overlord-default:codex-node24`
  se usi Node, altrimenti aggiungi questi pezzi in `initialize`.
- **`initialize`**: comandi di shell eseguiti **una volta in build**, come root e con rete. Mai in
  sessione. Vengono solo dalla configurazione amministrativa, mai da un repository.
- **`env`**: variabili non segrete, presenti in ogni comando dell'ambiente.
- **`cache: true`**: volume persistente su `/cache`, condiviso tra i lavori dello stesso blueprint, con
  `npm`, `pnpm`, `yarn`, `pip`, `uv`, `go`, `cargo`, `gradle`, `maven` già puntati lì. Riduce l'avvio a
  freddo. **Rischio**: una cache condivisa può essere avvelenata da un repository ostile e usata da un
  altro; usa blueprint (e quindi cache) separati per repository di fiducia diversa.
- **Tag e rinnovo**: l'immagine si chiama `overlord-blueprint:<hash>` del Dockerfile generato, quindi
  cambiare `base` o `initialize` ne crea una nuova. Si ricostruisce se manca o è più vecchia di
  `maxAgeHours` (default 168, con `--pull`). Le build avvengono **all'avvio**: cambiare un blueprint
  richiede riavvio, come per i backend.
- Non si può usare insieme a `image`. Solo backend docker locale (non SSH).

## Confronto con Devin

| Devin                                        | Overlord                                                                            |
| -------------------------------------------- | ----------------------------------------------------------------------------------- |
| Blueprint YAML, build, snapshot              | `execution.blueprints`, build, immagine `overlord-blueprint:<hash>`                 |
| `initialize` (solo build)                    | `initialize`                                                                        |
| `maintenance` (dipendenze)                   | ricetta `setup` per repository (`execution.repositories`)                           |
| `knowledge` (comandi di riferimento)         | note per repository e playbook/skill; `verify` è **eseguito** da Overlord           |
| Livelli enterprise/organizzazione/repository | un livello: il blueprint scelto dall'ambiente                                       |
| Snapshot con repository e dipendenze dentro  | non fatto: i repository si clonano a ogni lavoro, la cache accorcia l'installazione |
| Segreti cifrati nel blueprint                | non fatto (vedi sotto)                                                              |

## Non fatto

- **Snapshot con repository e dipendenze già dentro.** Servirebbe clonare in build con un token in sola
  lettura. Oggi la cache di pacchetti copre buona parte del beneficio.
- **Servizi di appoggio** (database, code) come sidecar per Work.
- **Docker dentro l'ambiente** (`docker compose` nei test): il container ha rootfs in sola lettura e
  nessuna capability. Richiede un isolamento diverso (VM o runtime dedicato).
- **Segreti di progetto** per i test: iniettarli nell'agente aumenta il rischio di esfiltrazione.
  Andrebbero limitati ai comandi di verifica eseguiti da Overlord.
- **Blueprint dentro il repository** (`.overlord/blueprint.yaml`): è contenuto non fidato, servirebbe
  un'approvazione esplicita.
- **Più livelli** (organizzazione + repository) e build differenziali.
