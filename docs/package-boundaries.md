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
| provider | The Provider contract and the channel helpers; depends only on core |
| linear | Linear Provider: OAuth, webhook signature, intake, inbox and publishers |
| github | GitHub Provider: App credentials, PR follower, issue intake, PR and reply publishers |
| slack | Slack Provider: Events intake, signature check and the thread reply publisher |
| src | Composition, HTTP routes and admin configuration |

Domain and application do not import SDKs, filesystem, database or transports.
Adapters implement ports; the root wires up dependencies. `src/main.ts` only composes the modules in `src/wiring/`
(storage, settings, compute, providers, tools, execution, work, approvals, supervision, HTTP).
Provider packages import nothing from `src/`; `src/provider-plugins.ts` lists them, like `src/backend-plugins.ts`
lists the backends; `src/reply-plugins.ts` lists the channel providers and the reply destinations their packages
export. Outside those two lists `src/` names no provider (`test/provider-registration.test.ts`). In `src/`, routes live in `http/` and only translate HTTP; each `HttpExtension` declares the
status of its own errors (`errorStatus`).

In core/application, `ExecutionScheduler` and `EnvironmentService` are the public surface; their responsibilities
live in the `scheduler-*.ts` and `environment-*.ts` modules beside them. Both take one options object.

`StepGate` (`step-gate.ts`) is the only place that answers how a step of a Work is run, what waits for the owner and
what a decision sets off (ADR 0016). Routes, chat commands, reminders, the scheduler and publishing ask it; the root
builds one.
