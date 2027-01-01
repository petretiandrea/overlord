# Overlord

Personal software factory: it receives work from Linear, GitHub, Slack, webhooks, schedules and the console, and
has agents (Codex, Claude Code) carry it out in isolated environments (Docker, Docker over SSH, Kubernetes).
TypeScript hexagonal core, SQLite, durable scheduler. Domain vocabulary: [GLOSSARY.md](GLOSSARY.md).

## Getting started

Prepare .env following the [Compose guide](docs/manual/install-compose.md):

```sh
docker compose up -d --build
docker compose ps
```

Open http://127.0.0.1:3000/ and enter OVERLORD_API_TOKEN.
The first Codex image preparation requires a download; later starts reuse it.

A fresh installation contains a General agent, an empty folder and a Codex environment.
No repository or Intake rule is imported or chosen automatically.

## Console

- **Board**: the Works, their requirements, plan and Tasks, what waits for you, and new manual Works.
- **Integrations**: agent engine logins (Codex, Claude Code), GitHub App and Linear.
- **Agents**: the agent registry, with its skills and tools.
- **Teams**: how a Work is run (coordinator, allowed agents, environment, approvals, budget).
- **Settings**: environments, triggers (Intake rules and automations), repositories and work files, usage,
  notes, security, limits and backends, history.
- **How it works**: the flow, explained in the console.
- **Manual**: this documentation, under `/app/docs`, matching the running release.

A Linear issue keeps one Work, with its files, across Agent Sessions. An **Intake rule** says which events start
a Work and which Team runs it; a request that matches none stays visible and can be reprocessed.

**[Manual](docs/manual/index.md)** (also in the console) · [Kubernetes](docs/manual/install-kubernetes.md) ·
[Implemented design](docs/design/design-v2.md) · [API](docs/manual/api.md) · [Decisions](docs/adr/README.md) ·
[Handoff for the incoming agent](HANDOFF.md).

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
