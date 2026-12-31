# Plan: give `src/` back to composition

Source: the architecture review of 2026-12-30. `src/` had 56 flat files (about 9k lines). It mixed pure domain logic,
adapters for Linear, GitHub and Slack, and 19 files carrying routes. `docs/package-boundaries.md` says `src` is
composition, API and admin configuration. Each phase is one local branch stacked on the previous one, and must leave
`npm run lint`, `npx tsc -b`, the UI typecheck and `npm test` green. Behaviour does not change: these are moves and
narrowed interfaces, not new features.

## Phase 1: the Provider contract in its own package (`refactor/provider-contract`)

- New package `@overlord/provider`. It holds `Provider`, `ProviderHost`, `HttpExtension`, `Ingest`, the
  pull-request signal types and `ApprovalRequest`, and depends only on core, express and zod.
- `ProviderHost.work()` returns a narrow `ProviderWork` port (ingest, cancelResource, routing settings) instead of
  the `UnifiedWorkService` class.
- `cancelResource` takes the resource, which removes the hard-coded `"linear"` in `unified-work.ts`.
- `src/providers.ts` keeps only `ProviderRegistry` and its route.

## Phase 2: every Provider in its package (`refactor/provider-packages`)

- `packages/linear`: Linear intake (`unified-linear.ts`) and `LinearProvider`.
- `packages/github`: the PR follower and the webhook route (`pr-follow.ts`), `GitHubIssueIntake`, the GitHub
  provider, and the GitHub reply publisher.
- New `packages/slack`: Slack provider, signature check, Slack HTTP intake and the reply publisher. There is one
  `chat.postMessage`.
- Generic channel helpers (`channelEvent`, `titleOf`, the reply targets) move to `@overlord/provider`, so the
  packages need nothing from `src/`.
- Webhook sources and schedules are built-in providers with no external service. They live in `src/providers/`.
- `builtin-providers.ts` becomes `src/provider-plugins.ts`, a list like `backend-plugins.ts` (ADR 0034).
- `main.ts` no longer builds `LinearProvider` itself.

## Phase 3: the Work module (`refactor/work-module`)

- The pure plan logic moves to `core/domain`: `describePlan`, `boardStage`, `planStatus`, `planSteps`,
  `requirementsSettled` and `requirementsRevision`.
- `src/work/` holds the Work service, the Work commands, the status sync, the requirement update, Task execution and
  the agent tools.
- The routes move to `src/http/work.ts` and only translate HTTP. They hold no list projection and no usage totals.
  The pass-through `work-commands-http.ts` goes away.

## Phase 4: Approval in one place (`refactor/approval-module`)

- Command parsing, `stepMode` and `stepBlocked` move to `core/domain`.
- The plan reminders move to `core/application`.
- `step-decisions.ts` splits into the decision (in `src/approval/`) and its route (in `src/http/`).
- Parsing `/approve` no longer pulls in HTTP.

## Phase 5: the shape of `src/` (`refactor/src-layout`)

```text
src/
├── main.ts          # composes wiring/ only
├── wiring/          # composition per area
├── http/            # thin routes
├── config/          # settings schema and store, auth CLI
├── providers/       # built-in providers with no external service (webhook, schedule)
├── work/            # Phase 3
└── approval/        # Phase 4
```

- `knowledge.ts` is split into the store and its route.
- `http-errors.ts` stops importing GitHub and skill-source errors. Each module declares its own error-to-status
  mapping.
- `main.ts` builds the scheduler, the Work service and the engine loop through `wiring/`.
- Update `docs/package-boundaries.md`, the AGENTS.md table and `test/provider-registration.test.ts`, so that no
  provider name is left in `src/` outside the plugin lists.

Out of scope: changing behaviour, the HTTP API or the database. Pure files that rarely change, such as cron parsing,
move only if a phase already touches them.
