

> **Historical document.** This is the original design, kept for its rationale. It does not describe the current
> system: Bindings and routing Rules, among others, no longer exist. See the
> [implemented design](docs/design/design-v2.md) and the [decisions](docs/adr/README.md).
# Overlord — Agent Orchestration Domain Design

**Status:** Proposed design / implementation specification  
**Audience:** Coding agent implementing the redesign  
**Scope:** Provider-neutral domain/application core, adapter/package boundaries, Linear integration, routing, work/session lifecycle, execution environments, policies, and implementation plan.

> **Design goal:** Overlord is an agent orchestrator, not a Docker-specific agent launcher. One external Linear integration (`@overlord`) receives events; Overlord resolves which internal agent handles them, which workspace it should operate on, and whether to provision or reuse an execution environment.

## 1. Architectural principles

1. **Separate identity from execution.** An `AgentDefinition` describes an agent. A running process or container is not an agent.
2. **Separate desired environment from provisioned environment.** `EnvironmentDefinition` declares requirements; `EnvironmentInstance` is the concrete Docker container, Kubernetes pod, remote host allocation, etc.
3. **Separate agent runtime from infrastructure backend.** `AgentRuntime` knows how to invoke Codex/Claude Code/etc.; `ExecutionBackend` provisions and operates compute resources.
4. **Separate work from an execution attempt.** A Linear issue typically maps to one long-lived `Work`; each run/resume/retry is an `Execution`.
5. **Make decisions explicit and policy-driven.** Routing, environment lifecycle, session continuity, concurrency, work creation, cleanup, and security require configurable policies with defined defaults.
6. **Provider integrations are adapters.** Linear-specific concepts must not leak into the core domain except through normalized external references, identities, events and contextual metadata.
7. **Keep workspace independent of repositories.** Routing selects durable storage. Work can acquire zero, one or multiple repository checkouts through explicit catalog discovery; ambiguous selections require clarification.
8. **Do not assume sessions are portable.** Session resume capabilities vary by agent runtime; preserve a durable work log and workspace independently of compute lifetime.
9. **Prefer least privilege.** Treat webhook payloads, issue descriptions, comments and repository content as untrusted input.
10. **Dependency inversion is mandatory.** Domain and application core packages must never import Linear, Docker, Kubernetes, Codex, GitHub SDKs or transport frameworks. Concrete adapters import core contracts, never the reverse.
11. **Extensibility without core modification.** Adding a new trigger provider, compute backend, agent runtime, workspace provider or outgoing integration must require only a new adapter, registration and configuration—unless it introduces a genuinely new domain capability.
12. **Core policy, adapter mechanism.** Decisions about whether/what/when to run belong to domain/application policies. Provider protocols, execution commands and remote API interactions belong to adapters.

## 1A. Core versus adapters — normative architecture boundary

Overlord MUST be structured as a **ports-and-adapters / hexagonal architecture**. Distinguish:

- **Domain core**: pure business entities, invariants, typed identities, state transitions and pure policy decisions. No I/O, infrastructure identifiers or provider SDK types.
- **Application core**: provider-independent use cases orchestrating transactions, policies, ports and domain state (`IngestEvent`, `ResolveWork`, `ScheduleExecution`, `AllocateEnvironment`, `CompleteExecution`, `Reconcile`). It may depend on domain and abstract ports, but never concrete technologies.
- **Inbound adapters**: receive concrete external signals (Linear webhook, Telegram update, cron tick, CLI/API call), authenticate and normalize them into core commands/events. Never decide agent routing or environment lifecycle.
- **Outbound adapters**: implement core-defined ports for Docker, Kubernetes, SSH, Codex, Claude, Git checkout, PostgreSQL persistence, Linear status updates, GitHub PR creation, queues and secrets.
- **Composition root**: executable/bootstrap only; chooses adapters by config, injects dependencies, registers them, wires transport routes and starts workers. This is the **only** layer that knows the complete technology graph.

**Dependency direction (mandatory):**

```text
                         ┌─────────────────────────┐
   Linear webhook ───────▶│      INBOUND ADAPTER    │◀──── Telegram / Cron / API
                         └────────────┬────────────┘
                                      │ normalizes and invokes
                                      ▼
                         ┌─────────────────────────┐
                         │    APPLICATION CORE     │
                         │  use cases + port calls │
                         └────────────┬────────────┘
                                      ▼
                         ┌─────────────────────────┐
                         │       DOMAIN CORE       │
                         │ entities + pure policies│
                         └─────────────────────────┘
                                      ▲
                     core-defined ports/interfaces
                                      │ implemented by
        ┌─────────────────────────────┴─────────────────────────────┐
        │                     OUTBOUND ADAPTERS                     │
        │ Docker | Kubernetes | SSH | Codex | Git | SQL | Linear API │
        └───────────────────────────────────────────────────────────┘

        cmd/overlord (composition root) wires concrete adapter → core port.
```

The arrows indicate calls/dependencies conceptually; compile-time dependency direction is **adapters → application/domain contracts** and **application → domain**. Ports belong to the core (typically the consuming application package). The domain MUST NOT import the application package.

### 1A.1 Core and adapter classification

| Concern | In core? | In adapter? | Enforcement rule |
|---|---|---|---|
| Agent identity, capabilities, selected runtime kind | Yes | Runtime implementation only | No Codex/Claude SDK types in domain structs |
| Trigger intake semantics, normalized resource identity, deduplication rules | Yes | Webhook verification, payload decoding, ack | No Linear webhook struct in application signatures |
| Binding resolution, routing precedence, work creation | Yes | Enrichment/fetch from Linear if needed | No `LinearIssue` in `RoutingPolicy` |
| Environment lifecycle, reuse eligibility, state machines | Yes | Docker/K8s/SSH provisioning, inspect, destroy | No container/pod commands in policies |
| Workspace isolation requirements, persistence and restoration policy | Yes | Git clone/worktree/mount/artifact mechanics | No Git library imports in domain |
| Session continuity and execution scheduling | Yes | Agent runtime session protocol and transport | No Codex session implementation in `Session` |
| Retry, quotas, approval, retention, side-effect intent | Yes | Queue, persistence, credential, webhook/API implementations | No provider-specific retry rules in orchestrator |
| External status update or PR creation intent | Yes, generic action intent | Linear/GitHub action implementation | Core emits typed intent, adapter translates to API |
| Storage schema implementation and transactions | Port & transactional requirements | PostgreSQL/SQLite/in-memory persistence | Domain does not contain SQL/ORM models |
| Configuration format and DI | Domain-level validated config types | YAML/env parsing and wiring | Do not let YAML parsing control domain decisions |

### 1A.2 Core owns technology-neutral contracts

- **Port interfaces** are declared by the *consumer* inside the application/core boundary, not in a `docker` or `linear` package. Prefer focused ports (`EnvironmentProvisioner`, `EnvironmentInspector`, `EnvironmentTerminator`) if a single large interface becomes cumbersome.
- **Inbound events** must use normalized identifiers and a small, versioned attribute model. Optional provider metadata may be kept as opaque/raw payload reference for audit, but business routing MUST depend on explicitly normalized fields or a provider-independent routing attribute contract.
- **Provider-specific mapping** belongs in adapters/configuration: e.g. Linear project UUID → `project` routing attribute → binding ID; never require a `linear_project_id` field on a core `Work`.
- **Persisted external references** may contain opaque `provider`, `integration_id`, `resource_type`, `resource_id` strings. The core may compare them but must not interpret Linear-specific syntax.
- **Agent runtime identifiers** such as `codex` are adapter registry keys in configuration, not hardcoded domain enum branches. Runtime-specific session handles are opaque, namespaced values stored behind a port.
- **Backend identities** such as Docker container IDs or Kubernetes pod names are opaque `ProviderResourceID` values. No business logic should parse their contents.
- **Capabilities** are typed, provider-neutral requirements advertised by adapters (e.g. `supports_exec`, `supports_persistent_volume`, `supports_native_session_resume`). Policy selects by capability; the adapter reports capability errors when unsupported.

### 1A.3 Technology-specific rules are configuration, not imports

Examples of permitted technology-specific behavior:

- `linear` inbound adapter validates Linear signatures, decodes webhook bodies and enriches provider context before producing a `TriggerEvent`.
- `docker` backend adapter translates `EnvironmentSpec` into Docker API calls, labels resources with Overlord IDs and returns an opaque instance handle.
- `kubernetes` backend adapter translates the **same** compatible `EnvironmentSpec` into Pods/Jobs; capability negotiation rejects unsupported features rather than leaking Kubernetes fields into the domain.
- `codex` runtime adapter translates `AgentRunRequest` into Codex protocol; `claude` adapter implements the same port with its own session handling.
- `linear` outbound adapter translates generic `ExternalAction` (such as status/comment) into supported Linear API operations; unsupported actions must fail explicitly.

**Anti-patterns to prevent:** `if event.Provider == "linear" { provisionDocker(...) }` inside core; passing raw SDK clients into `WorkService`; `Work.DockerContainerID`; `Session.CodexThreadID`; policies calling webhook APIs; `package core` importing `adapters/linear` or `adapters/docker`; and routing by free-form provider payload JSON in domain code.

## 2. Terminology and conceptual model

The familiar **When / Where / Who / What / Then** vocabulary is a configuration/view over a deeper domain model:

| Dimension | Domain concept | Meaning |
|---|---|---|
| **When** | `TriggerEvent` + `TriggerSubscription` | Which external event occurred and which events we accept |
| **Who** | `AgentDefinition` + `AgentRuntime` | Logical agent selection and specific agent engine |
| **Where** | `Workspace` + `EnvironmentDefinition` + `ExecutionBackend` | Work inputs and infrastructure capabilities |
| **What** | `Work` + `WorkInput` | Requested objective and subsequent messages |
| **Then** | `PostExecutionPolicy` / actions | Publish results, notify, open PR, wait, close, etc. |

**Do not conflate `AgentDefinition`, `AgentRuntime`, `AgentInstance`, `Session`, `Execution`, or `EnvironmentInstance`.** `AgentInstance` is optional in the first version; add it only when a separately managed persistent *actor* identity is needed (e.g. a personal agent with a durable mailbox). It is not needed just to execute the same agent definition many times.

### 2.1 Entity inventory

| Entity | Identity / responsibility | Suggested cardinality |
|---|---|---|
| `Integration` | A configured connection to an external provider (e.g. one Linear app/bot account `@overlord`) | 1 integration → many events |
| `TriggerEvent` | Normalized, immutable received event with stable provider event ID | Many events → 0..1 or more policy decisions |
| `TriggerSubscription` | Which events/actions the integration accepts | 1 integration → many subscriptions |
| `Binding` | Deterministic routing/configuration rule; maps context to agent, workspace, environment and policy set | Many bindings → one reusable agent definition |
| `AgentDefinition` | Versioned logical identity, instructions, tools, model config and supported capabilities | 1 agent → many works |
| `AgentRuntime` | Adapter/implementation for Codex, Claude Code, etc. | One runtime type → many executions |
| `WorkspaceDefinition` | Durable storage provider, isolation and version; no repository/ref | One definition → many workspaces |
| `WorkspaceInstance` | Durable files containing zero, one or multiple Work-owned repository checkouts | One work → one isolated workspace |
| `RepositoryCheckout` | Selected repository, base ref, assigned branch, relative path and publication state | One work → zero or many checkouts |
| `EnvironmentDefinition` | Declarative compute requirements, image/tooling/resources/network/secrets policy | One definition → many instances |
| `EnvironmentInstance` | Concrete provisioned Docker container, pod or remote allocation | One work/session/execution → zero or more instances over time |
| `ExecutionBackend` | Provision, execute, inspect and destroy compute | One backend type → many instances |
| `Work` | Durable logical task, often keyed to a Linear issue | One work → many inputs/executions |
| `WorkInput` | Ordered event/message/comment added to an existing work | One work → many inputs |
| `Session` | Logical conversation thread and resumable runtime context | One work → one active session by default; allow session rollover |
| `Execution` | One scheduled attempt to process one or more inputs | One work → many executions |
| `PolicySet` | Versioned effective decisions for routing, lifecycle, etc. | One binding → one effective policy set per work |

### 2.2 Key ownership rules

- `AgentDefinition` **does not own** a container, session or repository.
- `Work` owns the durable relationship to its source resource and records the selected agent, workspace and effective policy snapshot.
- `Execution` is the unit of scheduling, observability and retry. An execution references a `Session` and the `EnvironmentInstance` it uses.
- `EnvironmentInstance` is allocated to an explicit **scope** (`execution`, `work`, or `persistent-pool-key`), not permanently owned by an agent definition.
- A `Session` is logical and durable; a runtime-specific `session_handle` may become invalid and must be checked before resuming.
- A `WorkspaceInstance` may outlive a container, but its storage and cleanup rules must be explicit.

## 3. Linear integration: one `@overlord` entry point

**Known requirement:** Linear exposes a single Overlord integration identity (`@overlord`), not one Linear identity per internal agent. The webhook tells Overlord that the integration has been addressed/assigned or that a previously tracked issue changed. The webhook **does not itself choose** an internal agent or an environment.

### 3.1 Ingress flow

```text
Linear issue assigned/mentioned to @overlord (or comment on tracked issue)
  -> Linear webhook adapter
  -> verify signature + timestamp/replay protection
  -> durable raw event inbox (idempotency by provider event ID)
  -> normalize to TriggerEvent
  -> trigger eligibility policy
  -> resolve external resource (linear issue ID)
  -> find existing Work by (integration_id, provider, resource_type, resource_id)
       | existing -> event-to-input policy -> append WorkInput -> schedule/resume
       | missing  -> work-creation policy -> binding/router -> create Work + Session
  -> scheduling + concurrency policy
  -> environment lifecycle policy -> reuse/provision instance
  -> workspace materialization policy
  -> agent runtime start/resume
  -> persist output + execution status
  -> post-execution policy -> Linear updates/PR/notification/etc.
  -> retention/cleanup policy
```

Respond promptly to the webhook after durable ingestion. **Do not run the agent synchronously in the webhook request.** Acknowledge duplicate event delivery without duplicate work.

### 3.2 Normalized event contract

```go
type TriggerEvent struct {
    ID              string // Overlord event ID
    IntegrationID   string
    Provider        string // "linear"
    ProviderEventID string // immutable external delivery/event ID when available
    EventType       string // e.g. "issue.assigned", "comment.created"
    Resource        ExternalResourceRef
    Actor           ExternalActorRef
    OccurredAt      time.Time
    ReceivedAt      time.Time
    PayloadRef      string // stored raw payload reference
    Context         map[string]string // team, project, labels, assignee etc.
}

type ExternalResourceRef struct {
    Provider string // "linear"
    Type     string // "issue"
    ID       string // stable provider ID, NOT human-readable OVL-123
    Display  string // "OVL-123"
}
```

Prefer the stable Linear issue ID for lookup. Human-readable issue identifiers are presentation metadata and may change. Make event deduplication keys explicit even if a provider has no unique delivery ID (fallback must be documented and tested).

### 3.3 Agent resolution for a new Linear issue

The internal agent is selected by a **RoutingPolicy**, based on explicit configured bindings for team/project/labels/other supported metadata. Recommended default priority:

1. An explicit authorized agent override attached to the work/event (if this feature is enabled).
2. Exact project binding.
3. Team binding.
4. Integration-wide default binding.
5. No eligible binding → mark event `unroutable`, emit an actionable diagnostic; **do not arbitrarily select an agent**.

Apply a deterministic `priority` plus a stable tie-breaker or fail on ambiguous matches. Routing rules and enabled overrides must be auditable. Do not use an LLM to pick an agent by default; any future model-based router is a separately controlled policy.

**Existing work:** do not reroute every new comment. Retain the work's selected agent and policy snapshot unless an explicit reassignment/migration action occurs.

### 3.4 Workspace/environment selection

`Binding` resolves an agent plus workspace and environment definitions. The workspace is a *separate* concept from environment. In particular:

- `linear.project=overlord` can map to the Overlord Git repository and a Go development environment.
- `linear.project=home-assistant` can map to another repository and a Python development environment.
- Both can use the same internal `developer` agent definition.
- Missing or unauthorized repository mapping is a routing failure, not an invitation to invent a repo.

## 4. Policy points — REQUIRED extension points

**Implementation requirement:** every decision below must have a named policy interface, at least one default implementation, a typed config, tests and traceable decision logging. Avoid hardcoding policies into provider handlers, runtime adapters or backend adapters.

| Policy | Decision | Suggested default | Alternatives/extension |
|---|---|---|---|
| `TriggerEligibilityPolicy` | Does the event qualify? | configured assignment to `@overlord`, events for already tracked issues | mentions, labels, workflow status changes |
| `WorkCreationPolicy` | New Work vs append to existing? | one Work per `(integration, issue ID)` | per comment, per workflow run, explicit force-new |
| `RoutingPolicy` | Which internal agent, workspace and environment? | deterministic project/team binding | explicit override, skill/capability-based router |
| `RoutingFailurePolicy` | What if routing fails/ambiguous? | park as `unroutable` + alert/comment | fallback binding, dead-letter review |
| `EnvironmentLifecyclePolicy` | When create/reuse/destroy compute? | `per_work` for Linear coding issues | `per_execution`, `persistent` |
| `EnvironmentReusePolicy` | Is an existing environment compatible/safe? | only same work + exact config fingerprint, healthy | warm pool, cross-work reuse with sanitization |
| `WorkspaceMaterializationPolicy` | How to checkout/restore state? | isolated checkout/worktree per Work | per execution, shared read-only snapshot |
| `WorkspaceRetentionPolicy` | How long do worktrees/artifacts survive? | until Work closed + bounded retention | immediate, archive, manual |
| `SessionContinuityPolicy` | Resume runtime session or restart with reconstructed context? | resume if supported/valid, else rehydrate | fresh every execution, persistent session |
| `ConcurrencyPolicy` | How to handle simultaneous events/works? | one execution at a time per Work, FIFO inputs | coalesce, cancel/replace, parallel independent works |
| `RetryPolicy` | Which failures are retryable and with what backoff? | bounded exponential backoff for infrastructure failures | manual-only, retry agent failures |
| `ApprovalPolicy` | Which sensitive actions require approval? | deny by default / explicit approvals for writes outside workspace and external side effects | trusted automation mode |
| `CredentialPolicy` | Which secrets/tokens are injected? | scoped, short-lived, least privilege | backend-specific identity |
| `NetworkPolicy` | Which egress and inbound access are allowed? | restricted egress, no public inbound by default | allowlist, air-gapped |
| `PostExecutionPolicy` | What happens after run? | persist results + update Linear status/comment | PR creation, notifications, another work |
| `CleanupPolicy` | When destroy compute and release resources? | upon terminal execution or idle timeout per lifecycle | manual retain, pool return |
| `TimeoutPolicy` | Provision/run/idle/max lifetime? | bounded per phase; distinct idle and max lifetime | configurable by binding |

### 4.1 Environment lifecycle semantics — normative

#### `per_execution`

- Each `Execution` receives a fresh `EnvironmentInstance`.
- Never reattach a completed execution to its prior compute instance.
- Reuse **workspace data** or session transcript only if their independent policies permit it.
- Destroy the instance on success/failure/cancellation, with eventual cleanup for crash recovery.
- Good for high-isolation tasks, batch jobs, untrusted workloads.

#### `per_work` (recommended default for Linear)

- The first execution for a Work provisions an instance when none is available.
- Further inputs for **the same Work** may reuse the instance while it is healthy, permitted, compatible and within timeout/TTL limits.
- Different Linear issues use different environment allocations, even if they select the same `AgentDefinition` and `EnvironmentDefinition`.
- After idle timeout, the instance may be destroyed. Later events provision a **new instance for the same Work** and reconstruct workspace/session state as available.
- `per_work` **does not mean keep the container alive forever**.
- Work closure triggers configured finalization and eventual cleanup.

#### `persistent`

- The environment is allocated to a configured persistent **scope/key**, e.g. named personal agent instance or a dedicated pool tenant; do **not** implicitly key only by `AgentDefinition.ID`.
- Reuse across works only if identity, tenant, security, repository separation and sanitization policies explicitly allow it.
- Concurrency must define whether one active execution, multiple sessions in an instance, or an instance pool is supported.
- Support maximum lifetime, health checks, restart/reprovision and explicit deletion.
- Persistent compute is **not synonymous** with persistent conversation or shared filesystem state.

### 4.2 Environment reuse checks

Implement `CanReuse(instance, request) -> Decision` checking at minimum:

- instance state is ready/healthy and not terminating;
- allowed ownership/scope and tenant match;
- effective environment definition version/fingerprint matches;
- backend/runtime required capabilities are present;
- resource/workspace/secret/network isolation requirements match;
- instance not expired and capacity/concurrency permits reuse.

Never reuse solely on the Docker image name or agent ID.

### 4.3 Session continuity semantics

- Work stays durable when compute goes away.
- Persist all Work inputs, outputs, execution metadata and external artifacts.
- Store runtime-specific handles separately; never assume a Codex session ID is a Claude Code session ID.
- Attempt native resume only if runtime advertises it and the handle is valid; otherwise start a new runtime session with a bounded, auditable reconstructed context.
- Define context truncation/summarization as an explicit extension policy when needed; do not silently drop requirements.

### 4.4 Concurrency and event coalescing

- Exactly one active `Execution` per Work by default; different Works can execute concurrently within quotas.
- Append new `WorkInput` while an execution is running; after completion, drain pending inputs into the next execution.
- Idempotent webhook ingestion prevents duplicates; transactional work creation prevents two Works for one issue.
- Define behavior for close/cancel/reassign events during active runs and guard against stale completions updating closed work.
- Queue claims must use transactional locking/leases and be resilient to worker restarts.

## 5. Reference configuration (illustrative, not finalized syntax)

```yaml
integrations:
  - id: linear-main
    provider: linear
    identity: "@overlord"
    subscriptions:
      - issue.assigned
      - comment.created

agents:
  - id: developer
    runtime: codex
    instructions_ref: agents/developer.md
    capabilities: [terminal, filesystem, git]

environments:
  - id: go-dev
    backend: docker
    image: ghcr.io/example/go-dev:version-pinned
    resources: { cpu: 2, memory: 4Gi }
    network_policy: restricted

  - id: python-dev
    backend: docker
    image: ghcr.io/example/python-dev:version-pinned
    resources: { cpu: 2, memory: 4Gi }
    network_policy: restricted

workspaces:
  - id: overlord-repo
    provider: directory
    isolation: per_work

  - id: home-assistant-repo
    provider: directory
    isolation: per_work

bindings:
  - id: linear-overlord
    integration: linear-main
    match:
      project_id: linear-project-overlord-id
    priority: 100
    agent: developer
    environment: go-dev
    workspace: overlord-repo
    policies:
      work_creation: per_external_resource
      environment_lifecycle:
        mode: per_work
        idle_timeout: 30m
        max_lifetime: 24h
      session_continuity: resume_or_rehydrate
      concurrency: serial_per_work
      post_execution: update_linear

  - id: linear-home-assistant
    integration: linear-main
    match:
      project_id: linear-project-ha-id
    priority: 100
    agent: developer
    environment: python-dev
    workspace: home-assistant-repo
    policies:
      work_creation: per_external_resource
      environment_lifecycle:
        mode: per_execution
      session_continuity: resume_or_rehydrate
      concurrency: serial_per_work
```

Configuration resolution order: platform default → integration default → binding override → authorized per-work override. Persist an immutable **effective policy snapshot/version** on Work creation, and record any later explicitly applied migration.

## 6. Suggested Go ports and interfaces

The shapes below describe **interfaces**, not a mandate for package layout or exact signatures. Prefer typed enums and domain IDs over opaque strings in real code.

```go
type Router interface {
    Resolve(ctx context.Context, event TriggerEvent) (RouteDecision, error)
}

type RouteDecision struct {
    BindingID          string
    AgentID            string
    WorkspaceID        string
    EnvironmentID      string
    EffectivePolicySet PolicySet
    Reason             string
}

type WorkResolver interface {
    ResolveOrCreate(ctx context.Context, event TriggerEvent) (Work, bool, error)
}

type EnvironmentLifecyclePolicy interface {
    Decide(ctx context.Context, req AllocationRequest,
        candidates []EnvironmentInstance) (AllocationDecision, error)
}

type AllocationDecision struct {
    Action     string // provision, reuse, reject
    InstanceID string // for reuse
    ScopeKey   string
    Reason     string
}

type ExecutionBackend interface {
    Provision(ctx context.Context, spec EnvironmentSpec) (EnvironmentInstance, error)
    Inspect(ctx context.Context, instanceID string) (EnvironmentStatus, error)
    Exec(ctx context.Context, instanceID string, cmd Command) (ExecHandle, error)
    Destroy(ctx context.Context, instanceID string) error
}

type AgentRuntime interface {
    Capabilities() RuntimeCapabilities
    Start(ctx context.Context, req AgentRunRequest) (AgentRunHandle, error)
    Resume(ctx context.Context, req AgentResumeRequest) (AgentRunHandle, error)
}

type WorkspaceManager interface {
    Materialize(ctx context.Context, work Work, spec WorkspaceSpec) (WorkspaceInstance, error)
    Restore(ctx context.Context, work Work, instance EnvironmentInstance) error
    Finalize(ctx context.Context, work Work) error
}
```

**Boundary rule:** the orchestrator decides *what to do*; infrastructure adapters decide *how to do it*. The Linear adapter must never call Docker directly. The Docker adapter must not know Linear issue IDs.

## 6A. Proposed Go package/module structure (normative dependency boundaries)

Use a single Go module at first and organize packages by **architectural responsibility**, not one mega-package per technology. Suggested structure (adapt names to existing code, preserve the dependency rules):

```text
overlord/
  cmd/overlord/                     # entry point + composition root
  internal/
    domain/
      agent/                        # AgentDefinition, invariants
      work/                         # Work, WorkInput, Session, Execution, transitions
      environment/                  # definition, instance, lifecycle scopes
      workspace/                    # definitions and state
      trigger/                      # normalized TriggerEvent, ExternalRef
      policy/                       # policy config, decisions, pure evaluators
    application/
      ingest/                       # receive normalized event, inbox orchestration
      routing/                      # bindings, route resolution, work resolution
      execution/                    # schedule, allocate, start, resume, complete
      reconciliation/               # restart/lease/orphan recovery
      action/                       # issue provider-independent post-run intents
      ports/                        # interfaces consumed by application services
    adapters/
      inbound/
        linear/                     # Linear webhook verification + normalization
        telegram/                   # future
        cron/                       # future (timer → TriggerEvent)
        httpapi/                    # optional command/API boundary
      outbound/
        backend/
          docker/                   # Provision/Inspect/Exec/Destroy
          kubernetes/               # future
          ssh/                      # future
        runtime/
          codex/                    # AgentRuntime implementation
          claude/                   # future
        workspace/
          git/                      # clone, worktrees, restore
        provider/
          linear/                   # Linear comments, issue updates
          github/                   # future PR/branch actions
        persistence/
          postgres/                 # repositories, transactions, inbox/outbox
          memory/                   # deterministic unit/integration tests
        secrets/                    # environment credential adapter(s)
        queue/                      # worker/queue implementation(s)
    platform/
      config/                       # parse and validate user configuration
      registry/                     # backend/runtime/provider factories
      observability/                # logging, tracing, metrics adaptors
```

**Dependency matrix (allowed import direction):**

| Source package | May depend on | Must NOT depend on |
|---|---|---|
| `domain/**` | standard library and minimal domain-safe libs | `application/**`, `adapters/**`, provider SDKs |
| `application/**` | `domain/**`, app-local `ports/**` | `adapters/**`, provider SDKs, concrete DB clients |
| `adapters/**` | selected `application/ports`, `domain` types, external SDK | other provider adapter implementations, `cmd/**` |
| `platform/config`, `platform/registry` | config/contracts, selected adapter constructors only at wiring edge | business decision logic |
| `cmd/overlord/**` | all required packages for wiring | domain algorithms, duplicated policy logic |

If a repository already uses `pkg/`, preserve the same layering and directed imports rather than migrating folders just for aesthetics. **No generic `util` or `interfaces` dumping ground.** Put an interface near its consumer, not its implementor.

### 6A.1 Port and DTO design rules

- Application ports accept/return **core-owned DTOs** (`TriggerEvent`, `EnvironmentSpec`, `EnvironmentHandle`, `RuntimeSessionHandle`, `ExternalAction`) with no SDK objects or provider-specific embedded structs.
- `context.Context` is an orchestration concern and is fine on I/O ports. Domain policy evaluators should be deterministic functions of inputs and explicit configuration (clock, randomness and external state injected as inputs).
- Define `RuntimeAdapter` and `ComputeBackend` capabilities separately from their identity. Return `UnsupportedCapability` rather than silent fallback.
- Version input/event schemas and preserve unknown incoming fields only in adapter-owned raw payload storage. Store canonical normalized event snapshots for deterministic reprocessing.
- Keep both **state-changing ports** (provision/exec/destroy/publish) and **query ports** (inspect/read/find) testable with in-memory implementations.
- For provider-specific enrichment (e.g. resolving Linear project metadata), do it in the adapter or a dedicated provider metadata port before routing, not in a core policy.

### 6A.2 Provider-independent orchestration example

```go
// application/execution; types and interfaces belong to core packages.
type EnvironmentProvisioner interface {
    Provision(ctx context.Context, spec EnvironmentSpec) (EnvironmentHandle, error)
}

type AgentExecutor interface {
    Start(ctx context.Context, req AgentRunRequest) (AgentRunHandle, error)
}

type Orchestrator struct {
    router      Router
    lifecycle   EnvironmentLifecyclePolicy
    provisioner EnvironmentProvisioner
    agent       AgentExecutor
    works       WorkRepository
}

// No import of adapters/inbound/linear, adapters/outbound/backend/docker
// or adapters/outbound/runtime/codex in this package.
```

The composition root constructs `docker.NewBackend(...)`, `codex.NewRuntime(...)`, `linear.NewWebhookHandler(...)`, `postgres.NewWorkRepository(...)` and injects them into application use cases. The route selects adapter **keys/capabilities**; a registry resolves those keys to the concrete instances at the outermost layer. Avoid a core switch over provider names or concrete implementations.

### 6A.3 Trigger adapters and outbound integration adapters are distinct

Linear has **two independent responsibilities**:

1. `adapters/inbound/linear`: receives one `@overlord` webhook, validates/authenticates, maps Linear issue identity + project attributes to a normalized core trigger. It may deliver provider-neutral commands to the application layer.
2. `adapters/outbound/provider/linear`: implements core-defined actions, e.g. commenting on/updating an issue; it does not route work or provision compute.

Supporting another trigger (e.g. Telegram) should only require a new inbound adapter + configuration/bindings. Supporting a new action target (e.g. Slack notification) should only require an outbound adapter + registration. **New triggers do not imply new core work types.**

### 6A.4 Policy implementations versus adapter implementations

| Policy | Core responsibility | Optional outer adapter responsibility |
|---|---|---|
| RoutingPolicy | Match normalized attributes to `AgentID` + workspace/environment definitions | Provider converts project/team/label facts to normalized attributes |
| EnvironmentLifecyclePolicy | Decide `provision`, `reuse`, `reject`, `terminate` from state, scopes, health and config | Docker/K8s/SSH reports state and implements requested action |
| SessionContinuityPolicy | Decide `resume`/`rehydrate`/`new` from session state and runtime capabilities | Codex/Claude actually resumes or starts sessions |
| ConcurrencyPolicy | Decide queue/serialize/cancel/coalesce | Queue adapter schedules messages, DB adapter enforces leases |
| PostExecutionPolicy | Choose typed action intents with identifiers and idempotency keys | Linear/GitHub/Slack adapters execute the appropriate intent |
| RetryPolicy | Decide retry classification and backoff | Provider adapters map native errors to normalized classes |
| Credential/NetworkPolicy | Express privilege requirements, approvals and allowed connectivity | Provisioner/secrets adapters enforce; reject if enforcement unavailable |

**Important:** A policy implementation belongs to `domain/policy` or `application/*` if it is pure/use-case logic. An adapter may implement a provider-specific capability or enforcement mechanism, but it MUST NOT become the authoritative home of the cross-provider decision.

### 6A.5 Required architecture tests

Add automated enforcement in CI:

1. Import guard: `domain/**` must not import `application/**`, `adapters/**`, Docker/Kubernetes/Linear/Codex SDK modules.
2. Import guard: `application/**` must not import `adapters/**` or concrete provider/DB packages.
3. Policy contract tests run against in-memory/fake ports, **without Docker, Linear, Kubernetes, network, or credentials**.
4. Reuse one fixture (`TriggerEvent` + bindings) through fake Linear- and Telegram-originated adapters; assert identical core routing decisions when normalized attributes match.
5. Backend contract suite run unchanged against Docker and fake backend; later against Kubernetes/SSH. Assert provision/inspect/exec/destroy, idempotency and normalized errors.
6. Agent-runtime contract suite run unchanged against Codex adapter and fake runtime; later Claude/OpenCode. Test resume supported/unsupported and cancellation.
7. Outbound action contract ensures an action intent can be handled by registered compatible adapters and unsupported actions fail explicitly.
8. Extension proof: a new fake `webhook-x` inbound adapter, `compute-x` backend and `runtime-x` agent can be registered **without editing `domain/**` or `application/**`**.
9. Dependency graph check in CI should flag forbidden edges, including transitive coupling through shared DTO packages.

## 7. Persistence, lifecycle and state machines

### 7.1 Minimum records

- `integrations` / `trigger_subscriptions`
- `inbound_events` (unique provider delivery key, processing state, raw payload ref)
- `bindings` (match spec, priority, references, policy overrides, version)
- `agent_definitions` (versioned)
- `environment_definitions` (versioned)
- `workspace_definitions` (versioned)
- `works` (unique integration + resource identity, selected definitions + policy snapshot, status)
- `work_inputs` (work ID, order, source event ID, payload)
- `sessions` (work ID, runtime kind, optional resumable handle, state)
- `executions` (work ID, session ID, attempt, input watermark, status, timing, error class)
- `environment_instances` (backend, external ID, scope key, spec fingerprint, health, owner, lease, timestamps)
- `workspace_instances` (work ID, location/artifact ref, state, cleanup metadata)
- `outbox_actions` (external side effects with retry/idempotency)

Enforce database uniqueness for work identity and inbound event identity. Consider an outbox/inbox pattern to avoid losing events between database commit and queue publish.

### 7.2 Suggested states

```text
Work:        open -> in_progress -> waiting -> in_progress -> completed
                  \-> failed | canceled | needs_attention
Execution:   queued -> provisioning -> running -> succeeded | failed | canceled | timed_out
Environment: requested -> provisioning -> ready -> busy -> idle -> terminating -> terminated
                                   \-> unhealthy | failed
```

State transitions must be explicit and idempotent. Define which terminal states can be reopened on a new valid Linear event, rather than assuming every comment should automatically restart closed work.

### 7.3 Crash and restart recovery

- Reconcile nonterminal environments against Docker/Kubernetes/SSH provider state.
- Mark orphaned instances and tear them down according to cleanup policy.
- Reclaim stale execution leases; retry only when safe according to RetryPolicy.
- Resume pending WorkInputs without duplicating external side effects.
- Use provider-independent environment instance records; never rely solely on process memory.

## 8. Security and multi-tenancy requirements

- Authenticate Linear webhook deliveries and reject invalid/replayed requests.
- Authorize who may assign work to `@overlord` and who may change agent/binding/workspace choices.
- Never inject arbitrary untrusted issue/comment text into privileged system instructions.
- Apply command, secret, filesystem and network policies before execution; treat model-generated tool calls as untrusted actions.
- Restrict repository write scopes and Git credentials to selected checkout and approved operations. Resolve GitHub App bot user identity, inject author and committer, reject publication of new commits with mismatched identity.
- Avoid sharing persistent compute across security principals without strong isolation/sanitization.
- Mask secrets in logs and persisted transcripts.
- Record decisions with `work_id`, `execution_id`, `agent_id`, `binding_id`, `environment_instance_id`, policy version and reason.

## 9. Example scenario — one Linear bot, multiple repos

1. Linear issues `OVL-123` and `HA-42` are both assigned to the same external identity: `@overlord`.
2. Webhooks arrive via the **same** Linear integration.
3. Routing maps the Overlord project to `developer` + `overlord-repo` + `go-dev`, and Home Assistant to `developer` + `home-assistant-repo` + `python-dev`.
4. Two separate Works and Sessions are created; there is **one reusable AgentDefinition**, not two cloned agents.
5. `OVL-123` uses `per_work`: a second comment may reuse its healthy container, otherwise provision a new one while retaining the Work.
6. `HA-42` uses `per_execution`: every incoming unit of processing gets fresh compute, with independently restored workspace/context as authorized.
7. Both Works can run concurrently subject to global/tenant/backend quotas; neither may overwrite the other's workspace.
8. If the `OVL-123` container disappears, Overlord reprovisions without creating a new Linear Work or losing durable event history.

## 10. Implementation roadmap

### Phase 1 — Core model, ports and deterministic routing

- Establish domain/application/adapters/composition-root package boundaries and import-guard tests first.
- Introduce the entities and stable IDs above; keep API compatibility via adapters where practical.
- Define core-owned normalized trigger, execution, backend and action port contracts before implementing integrations.
- Normalize Linear events into a provider-neutral `TriggerEvent`.
- Persist inbox events with idempotent ingestion.
- Implement deterministic Binding matcher and RoutingPolicy.
- Implement `WorkResolver` keyed by stable Linear issue ID.
- Add tests for missing/ambiguous mappings, duplicate webhooks and repeated issue events.

### Phase 2 — Workspace and environment separation

- Move Docker implementation into an outbound backend adapter behind a core-owned `ExecutionBackend` port.
- Add `EnvironmentDefinition` vs `EnvironmentInstance` persistence.
- Implement WorkspaceManager independently from Docker.
- Add EnvironmentLifecyclePolicy for `per_execution` and `per_work` with idle TTL and compatibility checks.
- Provide reconciliation and orphan cleanup.

### Phase 3 — Sessions and robust execution

- Split `Work`, `WorkInput`, `Session`, `Execution`.
- Add runtime capability negotiation and `resume_or_rehydrate` behavior.
- Implement per-work serialization, retry policy, leases and cancellation.
- Add provider-independent `ExternalAction` intents and idempotent post-execution outbox; implement Linear/GitHub as independent outbound adapters.

### Phase 4 — Persistent environments and additional backends

- Implement `persistent` scoped allocation, isolation and max lifetime.
- Add Kubernetes and/or SSH backend without changing the core Work/Agent domain.
- Optionally add a first-class `AgentInstance` for persistent conversational actors, if a use case demands it.
- Add UI/API for bindings, effective policy inspection, environment lifecycle and manual intervention.

## 11. Acceptance tests — must pass

- [ ] One Linear bot (`@overlord`) routes separate projects to different environments with the same internal agent definition.
- [ ] Repeated events for the same issue reuse one Work, preserving its selected agent and policy snapshot.
- [ ] Two unrelated issues never reuse a `per_work` environment instance.
- [ ] `per_execution` creates new compute for each execution while preserving durable Work history.
- [ ] `per_work` reuses a healthy compatible instance, then reprovisions after idle shutdown without losing Work identity.
- [ ] `persistent` reuse is bound to an explicit security scope and rejects unsafe cross-work sharing.
- [ ] Concurrent webhook deliveries cannot create duplicate Works or duplicate processing for the same event.
- [ ] A new comment during a running execution is queued and processed according to ConcurrencyPolicy.
- [ ] Missing routing binding yields `unroutable`; empty workspace does not block repository discovery. Zero/one/multiple Work-owned checkouts need no preregistration.
- [ ] AgentRuntime without native resume still handles subsequent WorkInputs via a documented context rehydration path.
- [ ] Docker backend has no dependency on Linear domain objects; Linear adapter has no Docker dependency.
- [ ] Domain and application packages compile and pass policy tests without any external provider SDK.
- [ ] New trigger/backend/runtime/outbound-provider implementations can be wired without modifications to domain or application source files.
- [ ] Linear inbound and Linear outbound are separate adapters; neither contains core routing/lifecycle policy.
- [ ] CI fails on forbidden import edges and adapters sharing technology-specific DTOs with the core.
- [ ] Crash/restart reconciliation handles stale leases, orphan compute and pending WorkInputs.
- [ ] External writes/notifications are idempotent or explicitly guarded against duplicate effects.
- [ ] Policy decisions and environment allocation decisions are auditable with reasons.

## 12. Explicit design decisions to resolve before production

1. **Routing override surface:** Should the agent be overridden via labels, a Linear command/comment, UI, or only admin configuration? Define precedence and permission checks.
2. **Binding mutation semantics:** Are active Works pinned to a config snapshot (recommended), or can bindings update them live? Provide an explicit migration action if needed.
3. **Work closing/reopening:** Which Linear transitions close a Work? Can new comments reopen it? What happens to an active execution?
4. **Environment reuse safety:** For persistent environments, which scopes and isolation controls make cross-work reuse acceptable?
5. **Workspace durability:** Where are dirty worktrees, patches, branches and artifacts stored when compute is ephemeral?
6. **Session rehydration:** What is the max history/context budget, and what summaries/artifacts form the restart contract?
7. **Concurrency quotas:** Global, per integration, per agent definition, per work and per backend limits.
8. **Privileges:** Which actions can Overlord perform on Linear/GitHub without approval, and under whose identity?
9. **Exact provider event formats:** Verify current Linear API/webhook schemas and the events exposed by the installed integration; do not rely on sample event names as authoritative.
10. **Failure ownership:** Distinguish infra failure, runtime failure, policy denial and agent task failure, each with an explicit retry/notification strategy.

---

**Implementation directive:** Enforce hexagonal boundaries and import direction as a prerequisite, not a later refactor. Build around provider-neutral `Work`, `Session`, `Execution`, `AgentDefinition`, `WorkspaceDefinition`, `EnvironmentDefinition`, and `EnvironmentInstance`. Keep routing and lifecycle behind explicit policy interfaces. Initially implement deterministic Linear bindings and Docker, but ensure neither becomes a fundamental limitation of the domain. Preserve behavior with tests and incremental migrations rather than attempting an uncontrolled rewrite.
