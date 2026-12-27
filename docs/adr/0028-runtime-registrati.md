# 0028 Agent runtimes are registered descriptors

## Context

ADR 0003 made the agent runtime a port, but which runtimes exist was still a closed type: `"codex" | "claude"`
in the domain, the HTTP schemas and the console, and the Codex login lease written into the scheduler.
Adding a runtime (OpenCode is in the requirements) meant editing all of them.

## Decision

1. **Descriptor** (`core/domain/runtimes.ts`): pure data declared by each runtime package: id, name, the
   program the image must provide, the accepted settings, the login method and how many executions may use
   the login at once.
2. **Registration** (`core/application/runtime-registration.ts`): the descriptor plus a factory for the login
   (readiness, status, credentials), the model list and the `AgentRuntime`.
3. **One list** (`src/runtimes.ts`, `builtinRuntimes`): agent validation, the registry, login leases, the
   readiness check, `/runtimes` and the console derive from it. The first entry is the default runtime.
4. **Conventions**: the credential policy name is `<id>.login`; the login lease of ADR 0009 is
   `loginConcurrency: 1` in the Codex descriptor.
5. **Shared setup** (`core/application/runtime-setup.ts`): Git identity, execution tools, GitHub helper,
   skills, CLI and browser checks, settings check and failure mapping.

## Consequences

- A new runtime is its package plus one entry in `builtinRuntimes`. Still outside the descriptor: its CLI
  must be in the environment image, and `<id>.login` must be in `execution.allowedCredentials`.
- A released id is stored on agents and Works and must not change.
- `/setup/*` and `/agent/models` are replaced by `/runtimes/*` and `/runtime-login` (see the API).
- A registry agent with a setting its runtime does not accept is refused when created or imported, no longer
  only when it runs. Stored versions are not validated again.
- A runtime is controller code, not a loadable plugin (same boundary as ADR 0006).
- `npm run auth` still sets up only the Codex login.
