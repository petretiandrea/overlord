# 0034 Execution backends are registered plugins

## Context

ADR 0007 made every backend answer through ports, but building them was still written by hand in
`src/main.ts` (Docker, SSH, Kubernetes), each with its configuration read in its own way, and the
settings, their console page and the list of switched-off backends named `docker` and `kubernetes`.

## Decision

1. **`BackendPlugin { configSchema, create() }`** (`core/application/backend-registration.ts`), declared
   by the backend's package. `create` returns the backend, its workspace provider and its image port
   together.
2. **One list** (`src/backend-plugins.ts`). `composeBackends` builds the registries from it; the
   `backends` settings section and its switches in the console derive from the ids and labels.
3. **The configuration stays where it was.** A plugin names a file of the data folder (`configFile`,
   without it there is no backend: `kubernetes.json`) or reads the controller's environment (Docker and
   its separate worker). Every configuration is validated at start, also for a backend switched off.
4. **Remote machines** are a second port, `RemoteBackendPlugin`: any number of instances, added and
   removed while the controller runs. SSH is the only one; its entries stay in `sshBackends`.
5. The `directory` workspace provider belongs to the controller and is registered even with Docker off,
   so retention still reaches the folders of closed Works.

## Consequences

- A new backend with one instance per installation is its package plus one entry in `builtinBackends`.
  Its id is stored on environments and settings and must not change. Still outside the plugin: the
  package's place in the build (`tsconfig.json`, `package.json`), a new dependency of `src/`, and its
  chart or Compose wiring.
- A second kind of remote machine would need its own settings section.
- Stored settings, `kubernetes.json`, the pinned SSH endpoints and Compose/DinD are unchanged.
- A backend is controller code, not a loadable plugin (same boundary as ADR 0006 and 0028).
- `GET /settings` also lists the switchable backends (`backends: [{ id, label }]`).
