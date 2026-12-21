# 0001 Single hexagonal engine

**Context.** Manual jobs and Linear used parallel routing and delivery paths.
**Decision.** One engine (`Work` → `ScheduledExecution`) in `packages/core`, with the domain and use
cases free of external dependencies; adapters (SQLite, Docker, SSH, Codex, Claude, GitHub, Linear)
sit at the ports. Composition happens only in `src/main.ts`.
**Consequences.** A new channel or runtime is an adapter, not a change to the engine. No migration
or backward compatibility with the old engine.
