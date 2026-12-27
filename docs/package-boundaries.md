# Package boundaries

| Package | Responsibility |
| --- | --- |
| core/domain | Pure entities, routing and policy |
| core/application | Use cases, ports, scheduler and lifecycle |
| core/adapters | SQLite, agent catalog, Git workspaces and folders |
| codex, claude | Runtime descriptor, login, model catalog and AgentRuntime |
| docker | ExecutionBackend |
| ssh | Verified transport and remote workspace |
| linear | OAuth, webhook signature, inbox and publisher |
| github | App credentials and PR publisher |
| src | Composition, API and admin configuration |

Domain and application do not import SDKs, filesystem, database or transports.
Adapters implement ports; the root wires up dependencies.
