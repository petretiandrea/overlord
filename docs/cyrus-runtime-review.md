# Cyrus: Codex e credenziali per Overlord

Esaminato `cyrusagents/cyrus` al commit `b71e70f0f5b1` (21 ottobre 2026). Clone locale: `/Users/andrea/Projects/cyrus`.

## Cosa fa Cyrus

- `CodexRunner` usa [Codex app-server](https://github.com/cyrusagents/cyrus/blob/b71e70f0f5b1/packages/codex-runner/src/CodexRunner.ts): thread persistenti, eventi, interrupt e input durante turno.
- Trasporto app-server usa comunque [processo figlio e JSON-RPC su stdin/stdout](https://github.com/cyrusagents/cyrus/blob/b71e70f0f5b1/packages/codex-runner/src/backend/appServerClient.ts). Vantaggio rispetto a `codex exec`: lifecycle interattivo, non assenza di pipe.
- [Configurazione Codex](https://github.com/cyrusagents/cyrus/blob/b71e70f0f5b1/packages/codex-runner/src/config/CodexConfigBuilder.ts) sceglie `codexHome` esplicito, poi `CODEX_HOME`, poi `~/.codex`; verifica sottoscrizione con `codex login status`. Non gestisce login ChatGPT con protocollo privato.
- GitHub usa [autenticazione `gh` CLI](https://github.com/cyrusagents/cyrus/blob/b71e70f0f5b1/packages/config-updater/src/handlers/checkGh.ts) e gestione token propria nell'edge worker.

## Decisione Overlord

Overlord mantiene `CODEX_HOME` condiviso nel data dir e login tramite CLI: questo supporta sottoscrizione ChatGPT senza API key. Mantiene `codex exec --json` nel Dev Container per job delimitati e isolamento Docker. [OpenAI Docs](https://developers.openai.com/blog/codex-as-a-platform) indica `codex exec` per job non interattivi e app-server per conversazioni persistenti con steering. Spostare SDK/app-server sull'host romperebbe vincolo di esecuzione nel Dev Container; app-server dentro container richiederebbe nuovo trasporto JSON-RPC e test di lifecycle.

Codex vive in `packages/codex/` e implementa `AgentRunner` di `packages/core/`; `WorkspaceRunner` gestisce repository, ambiente e checks. Errore evento `turn.failed` fallisce run anche se processo termina con codice zero. Valutare app-server solo quando follow-up durante turno, approvazioni interattive o sessioni concorrenti diventano requisiti del prodotto.
