# 0007 Execution backends: capabilities, not names

## Context

The core asks each backend only for `ExecutionBackend` (provision, exec, destroy…), but the
controller bypassed the port in five places: `instanceof DockerExecutionBackend` to prepare and check
images (`main.ts`), `backend === "docker"` for blueprint, toolchain and configuration validation
(`routing-http.ts`, `spawn-check.ts`, `unified-work.ts`, UI), a hand-written rule to pair workspace
and backend, and a Compose/DinD-specific preflight (`runtime-preflight.ts`). SSH-Docker backends
already skipped the image check because their key is not `docker`; a Kubernetes backend would have
been yet another special case.

## Decision

1. **Capability instead of name.** `BackendCapabilities` gains `blueprint: "required" | "unsupported"`.
   Required blueprint, detected toolchain and image check depend on it, never on the key.
2. **Image preparation as a separate port** `EnvironmentImages { check(blueprint, tools), prepare(blueprint, { refresh }) }`,
   registered by backend key alongside the backend. It does not live on `ExecutionBackend` because
   preparation may not go through the backend (registry, `crane` from the controller, pre-built
   images). Absent port = the backend has no concept of an image. `provision` still guarantees the
   image or fails explicitly.
3. **Optional `validateDefinition?(definition): string[]`** on `ExecutionBackend`: each backend
   validates its own `configuration` keys.
4. **Workspace↔backend pairing declared at registration** (backend key → workspace provider key),
   not as a capability: it is wiring, not a property of the backend.
5. **Optional `preflight?(signal): Promise<ReadinessCheck[]>`** on `ExecutionBackend`. At startup,
   problems are logged without stopping the controller; they appear in "Environment check". Only
   errors that prevent building the adapter remain fatal.
6. `GET /backends` exposes `{ key, capabilities, workspaceProvider }` to the UI.

## Consequences

- New ports are added in `execution-ports.ts`/`domain/execution.ts`; the domain model
  (Work, Session, Execution) does not change.
- `ReadinessCheck` (`{ id, label, status, detail, fix }`) moves into the core domain; the spawn check
  reuses it.
- `runtime-preflight.ts` is split: building the DinD transport remains fatal, the shared-filesystem
  probe becomes the Docker backend's `preflight`.
- SSH-Docker backends get the image and toolchain check like local Docker.
- The backend contract suite covers the optional ports with conditional cases; the fake implements
  all of them.
