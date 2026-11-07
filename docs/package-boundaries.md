# Confini dei package

| Package | Responsabilità | Dipendenze ammesse |
| --- | --- | --- |
| `core` | Contratti, coordinamento, recipe, workspace e persistenza | Nessun adapter di agente, runtime o sorgente |
| `codex` | CLI Codex, autenticazione, modelli e adapter host in sola lettura | `core` |
| `acp` | Protocollo ACP e sessioni agente | `core` |
| `docker` | Creazione e ciclo di vita dei container, runtime base | `core` |
| `github` | GitHub App, repository e credenziali Git | `core` |
| `linear` | Webhook, sessioni Linear e tool Linear | `core` |
| `src` | Composizione degli adapter e API HTTP | Package necessari |

`DockerEnvironment` riceve dalla composizione immagine e Dockerfile predefiniti. Attualmente `codexProjectRuntime` fornisce il fallback; Docker non importa Codex. Allo stesso modo, Docker riceve credenziali, directory skill e metadati MCP tramite contratti. `HostReadOnlyEnvironment` è nel package Codex; `ExecutionEnvironments` nel core seleziona l'ambiente richiesto dalla recipe.

`SessionCapabilityProvider` nel core assegna tool in base a sorgente, workspace, Task e Run. Composizione collega Linear; Docker e Codex ricevono lease senza conoscere payload Linear. Container base appartiene al workspace, mentre token MCP sono passati solo alla `docker exec` del Run. Output e credenziali temporanee sono montati dalla directory privata dello workspace.

Skill globali: `OVERLORD_DATA_DIR/skills/`. La skill integrata `overlord-runtime-request` è in `packages/core/skills`. L'adapter Codex la installa nella directory globale e sincronizza le skill nella propria home per i turni base; Docker monta la directory globale nei container. Skill del repository restano nel repository.

Limite attuale: `core` conosce ancora i tipi di agente `codex` e `acp` nello schema recipe; la UI MCP usa ancora il comando Codex. Il bootstrap GitHub nel runtime Docker usa convenzioni GitHub. Nuovi provider possono usare i contratti di esecuzione e sessione, ma richiedono registrazione esplicita in schema, UI e composizione.
