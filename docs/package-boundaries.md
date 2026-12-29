# Package boundaries

| Package | Responsibility |
| --- | --- |
| core/domain | Pure entities, routing and policy |
| core/application | Use cases, ports, scheduler and lifecycle |
| core/adapters | SQLite, agent catalog, Git workspaces and folders |
| codex, claude | Runtime descriptor, login, model catalog and AgentRuntime |
| kubernetes | Backend plugin: Pods, PVC workspaces and images |
| docker | Backend plugin: ExecutionBackend, images and the separate Docker worker |
| ssh | Remote backend plugin: verified transport and remote workspace, on the docker backend |
| linear | OAuth, webhook signature, inbox and publisher |
| github | App credentials and PR publisher |
| src | Composition, API and admin configuration |

Domain and application do not import SDKs, filesystem, database or transports.
Adapters implement ports; the root wires up dependencies. `src/main.ts` only composes the modules in `src/wiring/`
(storage, settings, compute, providers, tools, execution, approvals, supervision, HTTP).

In core/application, `ExecutionScheduler` and `EnvironmentService` are the public surface; their responsibilities
live in the `scheduler-*.ts` and `environment-*.ts` modules beside them. Both take one options object.
