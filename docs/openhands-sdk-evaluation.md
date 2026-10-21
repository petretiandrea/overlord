# Valutazione OpenHands Software Agent SDK

Ricerca: 21 ottobre 2026. Fonti primarie: repository e release OpenHands. Versione valutata: SDK/Agent Server `v1.57.0`; TypeScript client `1.57.0`.

## Esito

OpenHands è candidato valido per **runtime agente isolato**, non per core Overlord.

**Correzione decisiva per questo pilot:** OpenHands supporta la sottoscrizione ChatGPT senza API key in due modi distinti. SDK Python offre `LLM.subscription_login(vendor="openai")` con OAuth e cache in `~/.openhands/auth/`; Agent Server può avviare Codex CLI via ACP, riusando `~/.codex/auth.json` oppure ricevendo `CODEX_AUTH_JSON` in un container. Il primo usa l'agente OpenHands con modelli Codex; il secondo usa l'agente Codex. [LLM Subscriptions](https://docs.openhands.dev/sdk/guides/llm-subscriptions) · [ACP Agents](https://docs.openhands.dev/openhands/usage/agent-canvas/acp-agents)

Overlord deve continuare a possedere mapping `Linear → Project → policy/recipe`, deduplicazione webhook, coda, audit, stato business, PR e retry. OpenHands possiede conversazione, strumenti e sandbox. Sostituire core Overlord con OpenHands sposterebbe queste responsabilità su componenti che SDK dichiara separati: SDK/Agent Server esegue conversazioni; repository `automation` possiede scheduling, webhook, run history e dispatch. [Repository boundaries](https://github.com/OpenHands/software-agent-sdk/blob/1d057fe15d104758202a2f628e54d6f7bb065755/README.md#repository-boundaries)

Per Overlord TypeScript, integrazione consigliata: adapter `OpenHandsRunner` verso Agent Server remoto, immagine e client strettamente pinati alla stessa release. Non dipendere da API `main` o da semver minor come compatibilità garantita.

## Copertura richiesta

| Requisito Overlord | Evidenza SDK | Valutazione |
| --- | --- | --- |
| Lifecycle/sessione | `POST /api/conversations`, `GET/search/count`, PATCH, delete; `conversation_id` client-chosen rende create idempotente; worktree Git opzionale. | Coperto. Overlord salva `conversation_id` come run reference. [Lifecycle](https://github.com/OpenHands/software-agent-sdk/blob/1d057fe15d104758202a2f628e54d6f7bb065755/.agents/skills/verify-agent-server/references/feature-map/F04-conversation-lifecycle.md#conversation-lifecycle-and-catalog) |
| Workspace/container | Local filesystem; `DockerWorkspace`, Docker dev workspace, Agent Sandbox e Apptainer examples. Docker runtime per-conversation disponibile tramite Agent Server. | Coperto a livello container; recipe/devcontainer Overlord richiede traduzione in immagine Agent Server personalizzata o mount. In V1 il container **è** Agent Server: immagine devcontainer arbitraria non è sostituibile direttamente. [Docker example](https://docs.openhands.dev/sdk/guides/agent-server/docker-sandbox) · [Custom sandbox](https://docs.openhands.dev/openhands/usage/advanced/custom-sandbox-guide) |
| Streaming | WebSocket eventi per conversation; eventi persistiti/replay; session socket ha `delta`, `durable`, `item_aborted` e cursor `after_seq`. | Coperto. Persisti `seq` per reconnect; non usare progress transiente come audit. [Event socket](https://github.com/OpenHands/software-agent-sdk/blob/1d057fe15d104758202a2f628e54d6f7bb065755/.agents/skills/verify-agent-server/references/feature-map/F07-session-socket.md#how-to-get-to-it-agent-pov) |
| Stop/cancel | `POST /pause` e `POST /interrupt`; delete stoppa conversazione attiva. Goal loop ha `stop`/`resume` separati. | Coperto. Adapter deve esporre `interrupt`; `pause` non equivale a teardown. [Run controls](https://github.com/OpenHands/software-agent-sdk/blob/1d057fe15d104758202a2f628e54d6f7bb065755/clients/typescript/src/client/conversation-client.ts#L211-L233) |
| Persistenza/resume | Agent Server salva conversazioni, eventi e workspace su filesystem; catalogo/status/event replay sopravvivono restart; riattach via `conversation_id`. | Coperto per storage persistente. Configura volume, backup, retention e `OH_SECRET_KEY`; senza chiave segreti persistiti vengono persi/redatti. [Persistence](https://github.com/OpenHands/software-agent-sdk/blob/1d057fe15d104758202a2f628e54d6f7bb065755/openhands-agent-server/openhands/agent_server/README.md#secret-encryption) |
| Auth | `X-Session-API-Key`; WebSocket supporta prima frame auth; `OH_SECRET_KEY` cifra segreti at-rest. | Base server-to-server coperto. Nessun tenant/RBAC per conversation attestato: gateway Overlord deve autorizzare, creare chiavi per runtime, non esporre Agent Server pubblico. [Auth dependency](https://github.com/OpenHands/software-agent-sdk/blob/1d057fe15d104758202a2f628e54d6f7bb065755/openhands-agent-server/openhands/agent_server/dependencies.py#L44-L68) |
| Node/TypeScript | Package `@openhands/typescript-client`, ESM, browser-compatible, REST/WebSocket, remote conversation only. | Funzionale ma **alpha/non stable**: README dichiara breaking changes in qualsiasi release e sconsiglia produzione. [Warning ufficiale](https://github.com/OpenHands/software-agent-sdk/blob/1d057fe15d104758202a2f628e54d6f7bb065755/clients/typescript/README.md#openhands-agent-server-typescript-client) |
| Licenza/self-host | SDK, Agent Server e TS client MIT; immagini Agent Server pubblicate GHCR; server self-host documentato. | Compatibile con self-host. Verificare licenze immagini/dependency in security review. [MIT](https://github.com/OpenHands/software-agent-sdk/blob/1d057fe15d104758202a2f628e54d6f7bb065755/LICENSE) · [server self-host](https://github.com/OpenHands/software-agent-sdk/blob/1d057fe15d104758202a2f628e54d6f7bb065755/openhands-agent-server/openhands/agent_server/README.md#quick-start) |

## Maturità e rischio

Python SDK canonico richiede Python `>=3.12`; TypeScript è client remoto, non SDK runtime locale. [Python package](https://github.com/OpenHands/software-agent-sdk/blob/1d057fe15d104758202a2f628e54d6f7bb065755/openhands-sdk/pyproject.toml#L1-L34) · [TS package](https://github.com/OpenHands/software-agent-sdk/blob/1d057fe15d104758202a2f628e54d6f7bb065755/clients/typescript/package.json#L1-L55)

### Codex, credenziali e confini

- OpenHands SDK Python con `LLM.subscription_login()` usa la sottoscrizione ChatGPT tramite client LLM OpenHands. **Non esegue Codex CLI.** Supporta login iniziale via browser, cache in `~/.openhands/auth/`, refresh automatico; la guida elenca modelli ammessi. [LLM Subscriptions](https://docs.openhands.dev/sdk/guides/llm-subscriptions)
- Agent Server supporta agente Codex via ACP (`npx -y @zed-industries/codex-acp`). CLI usa login `codex login` in `~/.codex/auth.json`; su backend Docker, Canvas può salvare `CODEX_AUTH_JSON` come secret e passarlo alla conversazione. Questa modalità preserva Codex come agente esecutore; necessarie verifica pratica di login, secret scope e montaggio/trasmissione credenziali nel pilot. [ACP Agents](https://docs.openhands.dev/openhands/usage/agent-canvas/acp-agents)
- Agente OpenHands configurato con provider OpenAI via LiteLLM richiede invece API key; non confondere quel percorso con `subscription_login()` o ACP. [OpenAI provider](https://docs.openhands.dev/openhands/usage/llms/openai-llms)
- Agent Canvas include già automazioni issue→PR anche per Linear, ma documenta polling, API key Linear e commenti sulla issue. Questo non dimostra conformità al protocollo [Linear Agents](https://linear.app/developers/agents) già usato da Overlord. Overlord deve mantenere adapter Linear Agent standard e mapping progetto finché non verificato equivalente. [Issue to PR automation](https://docs.openhands.dev/openhands/usage/agent-canvas/prebuilt/issue-to-pr) · [Agent Canvas architecture](https://docs.openhands.dev/openhands/usage/agent-canvas/architecture)

`v1.57.0` è release corrente 21 ottobre 2026; precedente `v1.56.0` 19 ottobre. Cadenza e warning alpha → pin esatto di immagine/client/OpenAPI, test contrattuale su create/run/stream/interrupt/resume prima upgrade. [Release v1.57.0](https://github.com/OpenHands/software-agent-sdk/releases/tag/v1.57.0) · [client OpenAPI pinning](https://github.com/OpenHands/software-agent-sdk/blob/1d057fe15d104758202a2f628e54d6f7bb065755/clients/typescript/README.md#agent-server-api-contract)

## Pilot minimo

1. Avvia Agent Server `ghcr.io/openhands/agent-server:1.57.0-python` dietro rete privata con volume per run e `SESSION_API_KEY` + `OH_SECRET_KEY`.
2. Crea `OpenHandsRunner`: `create(idempotencyKey, workspace, prompt)`, subscribe WebSocket/cursor, `interrupt`, `getStatus`, `resume`, `teardown`. Prova prima Codex ACP con `CODEX_AUTH_JSON`; confronta `LLM.subscription_login()` solo se accettabile cambiare agente.
3. Lascia Overlord creare worktree e policy workspace; per ogni recipe prepara immagine Agent Server compatibile o mount nel sandbox. Verifica equivalenza con `overlord.yaml` prima di migrare un progetto.
4. Prova una issue Linear completa: duplicate webhook, restart Agent Server, reconnect stream, stop da Linear, retry e PR. Promuovi runtime solo dopo questi casi.

## Decisione

Adottare per pilot come backend agente. Non adottare come core finché TypeScript resta alpha e finché OpenHands non copre ownership Overlord: Linear, policy progetto, idempotenza, audit e lifecycle PR.
