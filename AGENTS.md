# Overlord: context for agents

Personal software factory. It receives Works from trackers (Linear), chat and the console,
and has agents (Codex, Claude Code) carry them out in isolated environments. One engine
for manual and Linear Works. Domain vocabulary: [GLOSSARY.md](GLOSSARY.md); use those
terms (Work, Agent, Execution backend, Blueprint, Readiness check...) and avoid the
"_Avoid_" ones (not "job", not "runtime" for backend).

## Where things are

| Path                                   | What                                                                                                                                                                                                                                                                                                                              |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/core`                        | Hexagonal core: `domain` (pure), `application` (use cases, ports, scheduler), `adapters` (SQLite, Git workspaces). No SDKs or I/O in domain/application.                                                                                                                                                                          |
| `packages/docker`, `ssh`, `kubernetes` | `ExecutionBackend` implementations (local Docker/DinD, Docker over SSH, native Kubernetes Pods), registered in `src/backend-plugins.ts` (ADR 0034).                                                                                                                                                                               |
| `packages/codex`, `claude`, `acp`      | Agent runtimes and logins, registered in `src/runtimes.ts` (ADR 0028).                                                                                                                                                                                                                                                            |
| `packages/provider`                    | The Provider contract (ADR 0033) and the channel helpers every provider package uses.                                                                                                                                                                                                                                             |
| `packages/linear`, `github`, `slack`   | One package per Provider: intake, publishers, HTTP routes; listed in `src/provider-plugins.ts`.                                                                                                                                                                                                                                   |
| `src/`                                 | Composition root (`main.ts` only composes; one module per area in `wiring/`; the Work module in `work/` (service, commands, Task execution, status sync, agent tools), its routes in `http/`, the timers in `engine-loop.ts`; GitHub credential rules in `permission-policy.ts`), HTTP API, admin config, spawn/readiness checks. |
| `ui/`                                  | React console (Vite).                                                                                                                                                                                                                                                                                                             |
| `charts/overlord`                      | Helm chart (wraps `stakater/application`).                                                                                                                                                                                                                                                                                        |
| `test/`                                | `node --test` suite, one file per area.                                                                                                                                                                                                                                                                                           |
| `deploy/`                              | `bump-version.mjs` and release helpers.                                                                                                                                                                                                                                                                                           |

More: [package boundaries](docs/package-boundaries.md), [implemented design](docs/guida/design-v2.md),
[API](docs/api.md), [ADRs](docs/adr/README.md), [roadmap](docs/roadmap-tasks.md),
[Kubernetes guide](docs/guida/kubernetes.md), [releasing](docs/releasing.md),
[how Kubernetes support was planned](docs/plans/kubernetes-backend.md).
`HANDOFF.md` holds operational constraints and lessons, no dated state; where it disagrees with this file, this file wins.

## Rules that are easy to break

- **Decide on capabilities, never on a backend key.** No `=== "docker"` or
  `instanceof DockerExecutionBackend` in core or `src/` (ADR 0007). Add a capability or a port instead.
- **No runtime id outside its package and `src/runtimes.ts`.** Core, HTTP and console derive from the registered
  descriptor (ADR 0028); `test/runtime-registration.test.ts` checks core.
- **No provider name in `main.ts` or the work tools.** What a service offers is declared by its `Provider`
  (ADR 0033); `test/provider-registration.test.ts` checks it.
- **Every backend must pass the shared contract suite** (`ExecutionBackend`, run on Fake, Docker and
  Kubernetes/kind). A new backend behaviour needs a contract case first.
- **Secrets:** per-execution variables go over exec stdin, never argv, env of the Pod spec or logs
  (ADR 0004, 0010). Claude uses only `CLAUDE_CODE_OAUTH_TOKEN`; Codex runs are serialised by the login lease (ADR 0009).
- **Kubernetes:** Pod Security `restricted`, namespace-scoped RBAC only, no RWX, no in-cluster image builds
  (ADR 0008, 0012, 0014). Overlord deletes a PVC only after archiving it and the retention time (ADR 0025).
- **Compose/DinD must keep working** unchanged. Do not `docker compose down -v` on existing data and do not restart
  the controller while executions are active.
- Do not run Prettier on Go templates under `charts/`.
- Tests never call real AI or publish to Linear/GitHub. Do not weaken or skip tests to get green.
- No migration or back-compat layers with the old engine. Upgrades between releases of this engine must keep
  existing data (ADR 0026): change a database only with a new step at the end of its migration list
  (`EXECUTION_MIGRATIONS`, `STATE_MIGRATIONS`), never by editing a released step.

## Commands

```sh
npm test            # builds first, then node --test test/*.test.ts (kind/docker cases skip without the env)
npm run lint        # version consistency + eslint + prettier --check
npm run typecheck
npm run bench:tick  # tick time as closed Works pile up; fails if it grows
npm run format
```

`test/setup.test.ts` needs the UI built (`npm run build`). Compose fixture and kind suites are opt-in; see
[README](README.md) and ADR 0013. Node ≥ 22, Helm 3.17.x for the chart.

## Workflow

- Work on a branch and open a PR to `main`; PRs are squash-merged, so the **PR title is the commit** and must be a
  Conventional Commit (`fix:`, `feat:`, `docs:`, `ci:`...). The `PR title` check enforces it.
- `semantic-release` runs on every push to `main`: `fix` → patch, `feat` → minor, `feat!` → major. It bumps versions
  with `node deploy/bump-version.mjs`, tags, and `release.yml` publishes multi-arch images (amd64 + arm64 on native
  runners) and the Helm chart (OCI) to GHCR. **Never move or recreate a tag**; fix forward.
- CI (`.github/workflows/ci.yml`): `verify` and `docker` on amd64 and arm64, `compose`, and `kubernetes` on kind
  (1.30 and latest). The repo is public, so Actions minutes are free; new pushes cancel older runs on the same branch.
- Commit messages and docs are in English. The owner talks to agents in Italian; reply concisely, evidence before prose.

## Deployment

The owner runs Overlord on a k3s cluster managed by a separate infrastructure repository (Argo CD, GitOps), using the
published chart. Changing what runs there is a pull request in that repository, not a `kubectl`/`helm` call from here,
and needs the owner's go-ahead. The GHCR image packages may need to be public or have a pull secret.
