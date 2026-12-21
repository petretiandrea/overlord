# Cyrus: Codex and credentials for Overlord

Reviewed `cyrusagents/cyrus` at commit `b71e70f0f5b1` (October 21, 2026). Local clone: `<path-to>/cyrus`.

## What Cyrus does

- `CodexRunner` uses the [Codex app-server](https://github.com/cyrusagents/cyrus/blob/b71e70f0f5b1/packages/codex-runner/src/CodexRunner.ts): persistent threads, events, interrupt and input during a turn.
- The app-server transport still uses a [child process and JSON-RPC over stdin/stdout](https://github.com/cyrusagents/cyrus/blob/b71e70f0f5b1/packages/codex-runner/src/backend/appServerClient.ts). Advantage over `codex exec`: interactive lifecycle, not the absence of pipes.
- [Codex configuration](https://github.com/cyrusagents/cyrus/blob/b71e70f0f5b1/packages/codex-runner/src/config/CodexConfigBuilder.ts) chooses an explicit `codexHome`, then `CODEX_HOME`, then `~/.codex`; it verifies the subscription with `codex login status`. It does not handle ChatGPT login with a private protocol.
- GitHub uses [`gh` CLI authentication](https://github.com/cyrusagents/cyrus/blob/b71e70f0f5b1/packages/config-updater/src/handlers/checkGh.ts) and its own token management in the edge worker.

## Overlord decision

Overlord keeps a shared `CODEX_HOME` in the data dir and login via the CLI: this supports a ChatGPT subscription without an API key. It keeps `codex exec --json` in the Dev Container for bounded jobs and Docker isolation. [OpenAI Docs](https://developers.openai.com/blog/codex-as-a-platform) indicates `codex exec` for non-interactive jobs and the app-server for persistent conversations with steering. Moving the SDK/app-server onto the host would break the constraint of running in the Dev Container; the app-server inside a container would require a new JSON-RPC transport and lifecycle tests.

Codex lives in `packages/codex/` and implements `AgentRunner` from `packages/core/`; `WorkspaceRunner` handles repositories, environment and checks. A `turn.failed` event error fails the run even if the process exits with code zero. Evaluate the app-server only when follow-ups during a turn, interactive approvals or concurrent sessions become product requirements.
