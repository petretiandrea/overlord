# OpenHands Software Agent SDK evaluation

Research: October 21, 2026. Primary sources: OpenHands repository and releases. Version evaluated: SDK/Agent Server `v1.57.0`; TypeScript client `1.57.0`.

## Outcome

OpenHands is a valid candidate for an **isolated agent runtime**, not for the Overlord core.

Overlord must keep owning the `Linear → Project → policy/recipe` mapping, webhook deduplication, queue, audit, business state, PRs and retries. OpenHands owns conversation, tools and sandbox. Replacing the Overlord core with OpenHands would shift these responsibilities onto components that the SDK declares separate: the SDK/Agent Server runs conversations; the `automation` repository owns scheduling, webhooks, run history and dispatch. [Repository boundaries](https://github.com/OpenHands/software-agent-sdk/blob/1d057fe15d104758202a2f628e54d6f7bb065755/README.md#repository-boundaries)

For TypeScript Overlord, the recommended integration: an `OpenHandsRunner` adapter towards a remote Agent Server, with image and client strictly pinned to the same release. Do not depend on the `main` API or on semver minor as guaranteed compatibility.

## Required coverage

| Overlord requirement | SDK evidence | Assessment |
| --- | --- | --- |
| Lifecycle/session | `POST /api/conversations`, `GET/search/count`, PATCH, delete; client-chosen `conversation_id` makes create idempotent; optional Git worktree. | Covered. Overlord stores `conversation_id` as the run reference. [Lifecycle](https://github.com/OpenHands/software-agent-sdk/blob/1d057fe15d104758202a2f628e54d6f7bb065755/.agents/skills/verify-agent-server/references/feature-map/F04-conversation-lifecycle.md#conversation-lifecycle-and-catalog) |
| Workspace/container | Local filesystem; `DockerWorkspace`, Docker dev workspace, Agent Sandbox and Apptainer examples. Per-conversation Docker runtime available through the Agent Server. | Covered, but Overlord's recipe/devcontainer remains its own responsibility. The SDK does not declare Linear/Dev Container mapping. [Docker example](https://github.com/OpenHands/software-agent-sdk/blob/1d057fe15d104758202a2f628e54d6f7bb065755/examples/02_remote_agent_server/02_convo_with_docker_sandboxed_server.py) |
| Streaming | WebSocket events per conversation; persisted/replayed events; the session socket has `delta`, `durable`, `item_aborted` and an `after_seq` cursor. | Covered. Persist `seq` for reconnect; do not use transient progress as audit. [Event socket](https://github.com/OpenHands/software-agent-sdk/blob/1d057fe15d104758202a2f628e54d6f7bb065755/.agents/skills/verify-agent-server/references/feature-map/F07-session-socket.md#how-to-get-to-it-agent-pov) |
| Stop/cancel | `POST /pause` and `POST /interrupt`; delete stops an active conversation. The goal loop has separate `stop`/`resume`. | Covered. The adapter must expose `interrupt`; `pause` is not equivalent to teardown. [Run controls](https://github.com/OpenHands/software-agent-sdk/blob/1d057fe15d104758202a2f628e54d6f7bb065755/clients/typescript/src/client/conversation-client.ts#L211-L233) |
| Persistence/resume | The Agent Server saves conversations, events and workspace on the filesystem; catalog/status/event replay survive restarts; reattach via `conversation_id`. | Covered for persistent storage. Configure volume, backup, retention and `OH_SECRET_KEY`; without the key, persisted secrets are lost/redacted. [Persistence](https://github.com/OpenHands/software-agent-sdk/blob/1d057fe15d104758202a2f628e54d6f7bb065755/openhands-agent-server/openhands/agent_server/README.md#secret-encryption) |
| Auth | `X-Session-API-Key`; WebSocket supports an initial auth frame; `OH_SECRET_KEY` encrypts secrets at rest. | Server-to-server baseline covered. No per-conversation tenant/RBAC attested: the Overlord gateway must authorize, create keys per runtime, and not expose the Agent Server publicly. [Auth dependency](https://github.com/OpenHands/software-agent-sdk/blob/1d057fe15d104758202a2f628e54d6f7bb065755/openhands-agent-server/openhands/agent_server/dependencies.py#L44-L68) |
| Node/TypeScript | Package `@openhands/typescript-client`, ESM, browser-compatible, REST/WebSocket, remote conversation only. | Functional but **alpha/not stable**: the README declares breaking changes in any release and discourages production. [Official warning](https://github.com/OpenHands/software-agent-sdk/blob/1d057fe15d104758202a2f628e54d6f7bb065755/clients/typescript/README.md#openhands-agent-server-typescript-client) |
| License/self-host | SDK, Agent Server and TS client MIT; Agent Server images published on GHCR; self-hosted server documented. | Compatible with self-hosting. Verify image/dependency licenses in a security review. [MIT](https://github.com/OpenHands/software-agent-sdk/blob/1d057fe15d104758202a2f628e54d6f7bb065755/LICENSE) · [self-hosted server](https://github.com/OpenHands/software-agent-sdk/blob/1d057fe15d104758202a2f628e54d6f7bb065755/openhands-agent-server/openhands/agent_server/README.md#quick-start) |

## Maturity and risk

The canonical Python SDK requires Python `>=3.12`; TypeScript is a remote client, not a local runtime SDK. [Python package](https://github.com/OpenHands/software-agent-sdk/blob/1d057fe15d104758202a2f628e54d6f7bb065755/openhands-sdk/pyproject.toml#L1-L34) · [TS package](https://github.com/OpenHands/software-agent-sdk/blob/1d057fe15d104758202a2f628e54d6f7bb065755/clients/typescript/package.json#L1-L55)

`v1.57.0` is the current release of October 21, 2026; the previous `v1.56.0` is from October 19. Given the cadence and the alpha warning → exact pin of image/client/OpenAPI, contract test on create/run/stream/interrupt/resume before upgrading. [Release v1.57.0](https://github.com/OpenHands/software-agent-sdk/releases/tag/v1.57.0) · [client OpenAPI pinning](https://github.com/OpenHands/software-agent-sdk/blob/1d057fe15d104758202a2f628e54d6f7bb065755/clients/typescript/README.md#agent-server-api-contract)

## Minimal pilot

1. Start the Agent Server `ghcr.io/openhands/agent-server:1.57.0-python` behind a private network with a per-run volume and `SESSION_API_KEY` + `OH_SECRET_KEY`.
2. Create `OpenHandsRunner`: `create(idempotencyKey, workspace, prompt)`, WebSocket/cursor subscribe, `interrupt`, `getStatus`, `resume`, `teardown`.
3. Let Overlord create the worktree/devcontainer and pass the working directory to the runtime; do not let the agent choose the workspace.
4. Try a complete Linear issue: duplicate webhook, Agent Server restart, stream reconnect, stop from Linear, retry and PR. Promote the runtime only after these cases.

## Decision

Adopt for the pilot as an agent backend. Do not adopt as the core as long as TypeScript remains alpha and until OpenHands covers Overlord's ownership: Linear, project policy, idempotency, audit and PR lifecycle.
