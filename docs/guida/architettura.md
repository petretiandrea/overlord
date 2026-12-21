# Architecture

```mermaid
flowchart LR
  M[Manual API] --> I[IngestEvent]
  L[Linear webhook] --> I
  I --> B[Binding and Work]
  B --> DB[(SQLite)]
  DB --> S[Single ExecutionScheduler]
  S --> W[WorkspaceManager]
  S --> E[ExecutionBackend Docker or SSH]
  S --> R[CodexRuntime]
  S --> O[Linear and GitHub outbox]
```

Hexagonal core: pure domain, use cases and ports in packages/core. Adapters persist to SQLite,
normalize Linear, prepare Git/empty folders, manage Docker/SSH and invoke Codex.

An Agent defines identity, instructions and model. A Binding links entry point, event, agent,
file source, environment and policy. A Work keeps an initial snapshot and a stable external resource.
A Session keeps continuity; an Execution is a single attempt.
Workspace files are durable; compute can be terminated and recreated.

A single scheduler handles both manual and Linear requests.
No repository is inferred from the content: a manual choice or a configured rule is required.
Duplicate events do not produce duplicate inputs. Leases and SQLite constraints prevent concurrent executions in the same Work.

[Details, migration and API](design-v2.md).
