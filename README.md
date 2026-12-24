# Overlord

v2 engine for manual jobs and Linear, based on the [design](overlord-design-v2.md).
TypeScript hexagonal core, SQLite, durable scheduler, Codex and Docker/SSH environments.

## Getting started

Prepare .env following the [Compose guide](docs/compose.md):

```sh
docker compose up -d --build
docker compose ps
```

Open http://127.0.0.1:3000/ and enter OVERLORD_API_TOKEN.
The first Codex image preparation requires a download; later starts reuse it.

A fresh installation contains a General agent, an empty folder and a Codex environment.
No repository or rule is imported or chosen automatically.

## Console

- **Works**: manual start, Linear requests, messages, results and commands.
- **Agents**: names, instructions and model shared by every entry point.
- **Rules**: Linear events → agent, files, environment and result.
- **Repositories**: Git sources available to works and rules.
- **Workspaces**: durable files per work.
- **Connections**: Codex, Claude Code, GitHub App and Linear.

The same Linear issue keeps its Work, files and settings even across new Agent Sessions.
Edited rules apply to new works. Requests without a matching rule stay visible
and can be reprocessed after a fix.

[Operations guide](docs/guida/README.md) · [Kubernetes](docs/guida/kubernetes.md) · [Architecture and API](docs/guida/design-v2.md) · [Handoff for the incoming agent](HANDOFF.md).

## Checks

```sh
npm test
npm run lint
npm run typecheck
```

Requires Node ≥ 22 (see [AGENTS.md](AGENTS.md)).

Simulated providers in the regular tests.
Compose fixture: `OVERLORD_V4_COMPOSE_TEST=1 node --import tsx --test test/compose-runtime-v4.test.ts`.
No AI calls or Linear/GitHub publishing during these tests.
