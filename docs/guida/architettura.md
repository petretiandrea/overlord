# Architecture

```mermaid
flowchart LR
  M[Manual start: console and API] --> I[IngestEvent]
  L[Linear, GitHub, Slack, webhooks, schedules] --> R[Intake rule and Profile] --> I
  I --> W[Work]
  W --> DB[(SQLite)]
  DB --> S[ExecutionScheduler]
  S --> F[WorkspaceManager]
  S --> E[ExecutionBackend: Docker, SSH, Kubernetes]
  S --> A[AgentRuntime: Codex, Claude Code]
  S --> O[Outbox: replies and pull requests]
```

Hexagonal core: pure domain, use cases and ports in packages/core. Adapters persist to SQLite,
normalize sources, prepare Git and empty folders, run compute and invoke the agent runtimes
(see [package boundaries](../package-boundaries.md)).

An **Agent** is a versioned registry entry: engine, instructions, skills and tools. An **Intake rule** says when
an event starts a Work; a **Profile** (Team) says how it runs. A **Work** is the stable unit tied to one external
resource and pins its route. It may hold a plan of **Tasks**, each with its own session and git worktree. An
**Execution** is a single attempt. Workspace files are durable; compute can be terminated and recreated.

One scheduler handles every source. No repository is inferred from the content: it is named in the request,
hinted by the Intake rule or found by the agent in the GitHub catalog. Duplicate events do not produce duplicate
inputs. Leases and SQLite constraints prevent concurrent executions of the same Work input or Task.

[Details and API](design-v2.md).
