# Architecture

Overlord is one controller process and the environments it starts. The controller receives requests, keeps every
Work in its database, decides what runs next, and starts agents in environments hosted by an execution backend. The
agents never hold long-lived secrets: they call back into the controller for tools and short-lived credentials.

## The big picture

```mermaid
flowchart LR
  subgraph Outside
    LIN[Linear]
    GH[GitHub]
    SL[Slack]
    EXT[Other services<br/>signed webhooks]
    YOU[You: console and API]
  end

  subgraph Controller["Controller (one process)"]
    HTTP["HTTP :3000<br/>console, API, webhooks"]
    PROV[Providers<br/>normalise events]
    INTAKE[Intake<br/>rule + Team]
    WORK[Work module<br/>requirements, plan, Tasks]
    GATE[Step gate<br/>approvals, autonomy]
    SCHED[Scheduler<br/>leases, retries, budget]
    ENV[Environment service<br/>images, readiness]
    OUT[Outbox<br/>replies, PRs, status]
    EXE["Execution endpoint :8081<br/>tools, credentials"]
    DB[(SQLite<br/>data directory)]
  end

  subgraph Backend["Execution backend"]
    direction TB
    E1[Environment<br/>agent runtime: Codex or Claude Code]
    WS[(Workspace<br/>checkouts of the Work)]
    E1 --- WS
  end

  LIN & GH & SL & EXT --> HTTP
  YOU --> HTTP
  HTTP --> PROV --> INTAKE --> WORK
  WORK <--> GATE
  WORK --> SCHED --> ENV --> Backend
  E1 -- MCP tools, GitHub tokens --> EXE --> WORK
  WORK --> OUT --> LIN & GH & SL
  PROV & WORK & SCHED & OUT --- DB
```

- **One controller, one replica.** It keeps state in SQLite in its data directory and takes a lock on it, so a second
  controller can never run against the same data ([ADR 0029](../adr/0029-controller-singolo.md)).
- **Two listeners.** Port 3000 serves the console, the API and the webhooks. The execution endpoint (8081 by default)
  is what agents call; it is never exposed outside the installation.
- **Files outlive compute.** The Workspace of a Work holds its checkouts and the agent's conversation. An environment
  can be stopped, evicted or recreated; the next one continues from the same files.

## Inside the controller

The code follows a hexagonal layout: a pure core, with everything that touches the outside world behind ports.

```mermaid
flowchart TB
  subgraph core["packages/core"]
    D[domain<br/>entities, routing, policy<br/>no I/O]
    A[application<br/>use cases, ports, scheduler]
    AD[adapters<br/>SQLite, Git workspaces]
    A --> D
    AD --> A
  end
  subgraph plugins["Plugins"]
    B[backends<br/>docker, ssh, kubernetes]
    R[agent runtimes<br/>codex, claude, acp]
    P[providers<br/>linear, github, slack]
  end
  SRC["src: composition root<br/>wiring, HTTP routes, settings"]
  B & R & P --> A
  SRC --> core & plugins
```

| Part              | Where                                          | What it does                                                                                           |
| ----------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Domain            | `packages/core/src/domain`                     | Works, Tasks, Teams, Intake rules, autonomy, situation: rules with no I/O                              |
| Application       | `packages/core/src/application`                | Scheduler, environment lifecycle, step gate, reconciliation; talks to the world only through ports    |
| Adapters          | `packages/core/src/adapters`                   | SQLite stores, Git checkouts and worktrees                                                             |
| Execution backends | `packages/docker`, `ssh`, `kubernetes`        | Start, inspect and stop environments; build or check images; run commands over exec                    |
| Agent runtimes    | `packages/codex`, `claude`, `acp`              | Run an agent turn, resume its session, refresh its login                                               |
| Providers         | `packages/linear`, `github`, `slack`, `provider` | Verify and normalise incoming events; publish replies, status and pull requests                      |
| Composition root  | `src/`                                         | Wires the modules together, serves HTTP and the console, stores the settings                          |
| Console           | `ui/`                                          | The React app you are reading this in                                                                  |

The controller decides from what a backend or runtime **declares** (capabilities, descriptors), never from its name.
That keeps a new backend or engine a plugin, not a change spread across the code
([ADR 0007](../adr/0007-contratti-backend.md), [ADR 0028](../adr/0028-runtime-registrati.md),
[ADR 0033](../adr/0033-provider-contratto-completo.md)). [Package boundaries](../package-boundaries.md) lists the rules.

## A request, end to end

```mermaid
sequenceDiagram
  autonumber
  participant L as Linear
  participant C as Controller
  participant B as Backend
  participant A as Agent (in its environment)
  participant G as GitHub

  L->>C: webhook: issue delegated to the bot (signed)
  C->>C: verify, store the delivery once, match an Intake rule
  C->>C: create the Work, pin its Team, agent and environment
  C->>B: provision the environment and the Workspace
  C->>A: start the coordinator's turn with the request
  A->>C: propose requirements and a plan (MCP tools)
  C->>L: show the plan, ask for approval
  L->>C: /approve plan
  loop each ready Task, in parallel up to the Team's limit
    C->>A: run the Task in its own worktree
    A->>C: ask for a GitHub token scoped to one repository
    A->>G: push its branch
    C->>C: merge the Task into the Work branch
  end
  C->>C: verification on a fresh clone of HEAD
  C->>G: open the pull request
  C->>L: link the PR, report the result
  G-->>C: review comment or failing check
  C->>A: correction Task
```

Every step writes to the database first and then acts, so a restart in the middle resumes where it was. A delivery
seen twice is recorded once, and leases keep two executions from ever running the same Task.

## Where it runs

### Docker Compose

```mermaid
flowchart LR
  subgraph host["One machine"]
    CTRL[overlord<br/>controller]
    DIND[docker<br/>Docker in Docker]
    CF[cloudflared<br/>optional tunnel]
    VOL[(overlord_data)]
    CTRL -- TLS --> DIND
    CTRL --- VOL
    DIND --- VOL
    DIND --> C1[agent container]
    DIND --> C2[agent container]
  end
  NET((Internet)) --> CF --> CTRL
```

The controller drives a dedicated Docker daemon over TLS; agent containers run with a read-only root, no
capabilities and only their Workspace mounted. An SSH backend adds remote machines running Docker. See
[Docker Compose](install-compose.md).

### Kubernetes

```mermaid
flowchart LR
  subgraph rel["Release namespace"]
    CTRL[controller Deployment<br/>1 replica, Recreate]
    PVC[(data PVC)]
    CTRL --- PVC
  end
  subgraph agents["Agents namespace (Pod Security restricted)"]
    P1[agent Pod] --- W1[(Workspace PVC)]
    P2[agent Pod] --- W2[(Workspace PVC)]
  end
  CTRL -- "Kubernetes API: Pods, PVCs, exec" --> agents
  P1 & P2 -- "execution port only" --> CTRL
  ING[Ingress or tunnel] -- "port 3000 only" --> CTRL
```

Each Work gets a Pod and a PVC in the agents namespace, created through namespace-scoped RBAC. NetworkPolicies, when
the chart enables them and the CNI enforces them, let `egress` agents reach the internet and the execution port only.
See [Kubernetes](install-kubernetes.md).

## Data

| What                                         | Where                                                   |
| -------------------------------------------- | ------------------------------------------------------- |
| Works, Tasks, executions, deliveries, outbox | SQLite databases in the data directory                  |
| Settings, Teams, Intake rules, Agents        | The same databases, edited from the console ([ADR 0023](../adr/0023-impostazioni-nel-database.md)) |
| Agent logins and integration secrets         | Files in the data directory (mode `0600`), never in the database or the API |
| Work files                                   | The Workspace: a folder (Docker) or a PVC (Kubernetes), archived when the Work closes |

Upgrades keep data: each database changes only through new steps appended to its migration list
([ADR 0026](../adr/0026-versione-schema-database.md)).

## Design records

The detailed designs are [design v2](../design/design-v2.md) (the engine) and [design v3](../design/design-v3.md)
(the software factory: Tasks, autonomy, Teams, feedback). Every decision that is hard to reverse has an
[ADR](../adr/README.md).
