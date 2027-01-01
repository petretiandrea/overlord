# Public API and entry channels

All protected routes require `Authorization: Bearer $OVERLORD_API_TOKEN` or, from the console, an
[OIDC session](auth-setup.md#console-sign-in-with-openid-connect). Errors have the
form `{ "error": "..." }` (404 not found, 409 conflict, 422 invalid request, 502 GitHub failed,
503 not available). A body that cannot be read is a 400 (not JSON) or a 413 (too large). Any other
failure is a 500 `Internal server error`; the cause is only in the controller's log.

## Pagination

The list endpoints (`GET /work`, `/board`, `/usage` for its `works`, `/workspaces`, `/routing/unassigned` and
`/orchestration/{works,events,executions,outbox,environments,scopes,workspaces}`) return one page, **newest first**:
`?limit=` records (default 100, at most 500). When there are more, the response carries an `X-Next-Cursor` header;
pass it back as `?cursor=` to get the next page. An invalid `limit`, `cursor` or `state` is a 422.

## Works

| Method and path                    | Purpose                                                                                                                                                                                                             |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /work`                       | Creates a Work: `{prompt, agentId, environmentId, workspaceId?, profileId?, idempotencyKey?, repositoryHints?}`. With the same `idempotencyKey` and the same body it returns the same Work; a different body → 409. |
| `GET /work`                        | List of Works, paginated; `?state=open\|closed` (closed: completed or canceled).                                                                                                                                    |
| `GET /work/:id`                    | Detail: inputs, executions (with `usage` and `timings`), outbox, workspace, `recovery`, `situation`.                                                                                                                |
| `GET /work/:id/trace`              | Timed steps: `{spans: [{id, executionId, parentId, kind, name, detail?, status, startedAt, endedAt}]}`, times in epoch milliseconds, `endedAt` null while a step runs.                                              |
| `GET /work/:id/events`             | SSE stream: sends the whole detail on every change (activity, plan, status). Heartbeat every 15 s. Use `curl -N` or `fetch` with an authorization header.                                                           |
| `GET /work/:id/diff`               | Changes (`git status`/`diff`) of the workspace repositories, read-only. Only while an execution is in progress (409 otherwise).                                                                                     |
| `POST /work/:id/turns`             | Next message `{prompt, idempotencyKey?}`. If the agent is working it is queued and read at the next turn (it does not interrupt the turn in progress).                                                              |
| `GET /work/:id/plan`               | Tasks, requirements and what waits for the owner (plan, requirements, publishing).                                                                                                                                  |
| `GET /work/:id/decisions`          | Approval decisions recorded for the Work.                                                                                                                                                                           |
| `POST /work/:id/decisions`         | `{step, decision: "approve"                                                                                                                                                                                         | "reject", revision?, note?}`: the single approval event (ADR 0016); starts the next turn, except for `feedback`and an approved`plan`, whose Tasks the scheduler runs (a parked or closed Work is reopened). |
| `PATCH /work/:id/requirements/:id` | Owner edit of a requirement: `{text?, status?: "open"                                                                                                                                                               | "done"                                                                                                                                                                                                      | "waived", evidence?}`. |
| `POST /work/:id/tasks/:id/retry`   | Retry a Task that failed or is in conflict (409 for any other status).                                                                                                                                              |
| `POST /work/:id/reconcile`         | Read-only check of external deliveries.                                                                                                                                                                             |
| `GET /usage`                       | Tokens, cost and time per Work (paginated), per agent and totals; see below.                                                                                                                                                   |
| `GET/POST/DELETE /knowledge`       | Per-repository notes (`{repository?, text}`), see below.                                                                                                                                                            |
| `GET /health`                      | `{ok, engine}`; 503 if the engine is not healthy. No token.                                                                                                                                                         |
| `GET /health/live`                 | `{ok}` as long as the process answers. No token.                                                                                                                                                                    |
| `GET /metrics`                     | Prometheus metrics. API token or `OVERLORD_METRICS_TOKEN`.                                                                                                                                                          |

`situation` is what is going on with the Work, derived by the server so that clients only render it: the Board `stage`,
`state` (`label`, `description`, `tone`, `activityAt?`), `next` (`who`: `you` or `nobody`, `title`, `text`), the progress
`steps`, the decisions `awaiting` the owner and the Task `progress`. The response types are exported by
`@overlord/core/domain` (`WorkDetail`, `WorkSituation`, `BoardEntry`, `PlanView`, `CheckoutDiff`).

## Usage and budgets

Every execution whose runtime was called records its usage, whether it succeeded, failed, timed out or was
canceled. `GET /usage` groups `agents` by the agent that ran each execution (a Task's own agent).

- `inputTokens`: input not read from the prompt cache. `cachedInputTokens`: input read from it. Executions
  recorded by earlier releases have both in `inputTokens`.
- `maxTokens` counts `inputTokens + outputTokens`.
- `unpricedExecutions`: executions that used tokens and reported no cost (Codex, or a Claude Code run cut off
  before its result). `maxCostUsd` cannot count them; with it set, a Codex execution says so in `decision`.

## Quality report

`GET /usage/quality` returns `{ rows }` (`QualityRow`), one row per agent version, model and skill versions, over
the whole history. Each execution records these, plus a hash of its instructions, in its `agent` field; executions
from before it are not counted.

- `executions`, `tasks`, `attemptsPerTask`, `failureRate`, `conflictRate`: the runs of that agent. Canceled and
  unfinished runs count neither way. In a Work with no plan each turn is one Task.
- `pullRequests`, `merged`, `closedUnmerged`, `mergedWithoutCorrection`: the PRs of the Works that agent led. The
  end of a PR comes from the `pull_request` webhook event; PRs opened before it was recorded are left out.
- A **human correction**, while the PR is open: a push by a GitHub user (the _Update branch_ button included), a
  review or comment by a trusted sender that is not an approval, or a further input on the Work.
- `correctionRounds`: per Work with a PR, the correction Tasks (reviews, CI failures, failed verification) plus the
  inputs sent while a PR was open.
- `costUsd`, `costPerMergedPr`: the whole cost of the Works whose PRs have all ended, closed unmerged ones
  included, over their merged PRs. Works that opened no PR are not in it. `null` when the runtime reports no cost.

## Following PRs (GitHub webhook)

1. In the console, **Integrations > GitHub > Pull request feedback > Set up webhook**: Overlord makes a
   secret, saves it with the app and sets the webhook address `https://<host>/github/webhook` and the
   secret on GitHub (`POST /github/app/webhook`). `GITHUB_WEBHOOK_SECRET` in the controller, when set,
   wins over the saved secret. An app created from the console over HTTPS already has it all.
2. On the app's settings page on GitHub (GitHub does not let an app change these by API): under
   _Webhook_ tick _Active_; read permissions for _Pull requests_, _Issues_, _Checks_ and _Actions_; events
   `pull_request`, `pull_request_review`, `pull_request_review_comment`, `issue_comment`, `check_run`, `issues`. The
   console section (`GET /github/app/webhook`) shows the address GitHub has, the missing events and
   the latest deliveries. Until a secret is set, `/github/webhook` answers 503.
3. PRs created by Overlord are recorded on the Work. Reviews (with text or change requests),
   comments and failed checks (`failure`, `timed_out`, `action_required`) from a trusted sender go through
   intake as events of that Work and **reopen it**. A failing check whose annotated files were all changed by
   one finished Task reopens that Task; anything else becomes a correction Task. The Task waits two minutes to
   collect the signals of the same push or review, then fixes the PR's branch and pushes it.
   For a failed GitHub Actions job the signal ends with the tail of its log, which needs _Actions: read_ on the
   App; without it the signal carries only what the check reported.
   When every PR of a Work is merged or closed, the Work is completed (after any running turn), signal Tasks that
   had not started are dropped, and later events on those PRs are ignored.
4. Trusted means CI, or a login in `feedbackOwners` (when empty: an owner, member or collaborator of the
   repository). What others write is kept on the Work, shown as untrusted and never given to an agent. Other
   bots' comments are ignored.
5. The Team's `feedback` step decides: `auto` (default), `approve` (the Task waits: console, or
   `/approve feedback` in the tracker) or `off`.
6. Limit: `maxFeedbackCorrections` of the Work's Profile (default 3) correction rounds per Work; beyond it the
   Work needs attention.

While a webhook secret is set and `feedback` is not `off`, agents are told to end their turn once the PR is
open instead of watching CI. Set the webhook up in the GitHub App as well, or nothing comes back.

The App's automatic creation manifest does not yet enable the webhook: configure it by hand.

## Costs and budget

`execution.budget` (all optional): `maxTokens`, `maxCostUsd`, `maxExecutions`, `maxMinutes`, summed
over the Work's **already completed** executions. When exceeded, the new execution fails with
"Work budget exceeded" and the Work needs attention. The check happens at the start of an
execution, not mid-turn: a single turn can exceed the limit. Claude Code reports cost in
USD; Codex only tokens. Console → "Costs".

## Skills from GitHub

Skills can be imported from a public GitHub repository or marketplace (a repository with
`.claude-plugin/marketplace.json`) instead of pasted as YAML. Only files are read, over HTTPS from
`api.github.com` and `raw.githubusercontent.com`; there is no git and nothing runs in an agent environment.
Private repositories are not supported, and GitHub rate limits unauthenticated calls.

- `PUT /registry/sources` `{ source }`, `DELETE /registry/sources` `{ source }`, `GET /registry/sources`: the
  repositories saved to browse. A source is `owner/repo`, `owner/repo@ref` or a `https://github.com/owner/repo` URL.
- `POST /registry/sources/catalog` `{ source }`: what the repository offers at one commit, grouped by plugin: each
  skill with its id, description, the text files next to it that would be imported, and the files that would not
  (scripts, agent manifests). Plugins that live in another repository are listed as `external`.
- `POST /registry/sources/install` `{ source, paths, prefix? }`: installs the chosen skill directories as **drafts**,
  each with `source` (repository, ref, the exact commit, path) and its files. A skill whose id is used by a different
  skill is not overwritten: install it with a `prefix`. Installing the same skill again adds its next version.

Only `.md` and `.txt` files are imported. When a skill refers to one of the others (a script, say), the catalog lists
it in `missing`, and so does each entry of `created` after an install: that skill arrives incomplete.

A skill is text that an agent reads, so an imported one is never active until someone has read it and activated it.
A skill assigned to an agent reaches it as an on-demand skill with the files next to it, not pasted into its
instructions.

## Agents

The registry is the only agent catalog ([ADR 0030](adr/0030-catalogo-agenti-unico.md)).

- `GET /registry/agents`: every version, plus `usage` per id (`profiles`, `works`).
- `POST /registry/agents` `{ name, role, runtime, instructions?, model?, effort?, settings?, skills?, enabled? }`: a
  new agent, active at once.
- `PUT /registry/agents/:id`, same body: publishes the next version (none when nothing changed). With
  `enabled: false` the agent is disabled.
- `DELETE /registry/agents/:id`: only an agent that no Profile, Work or Task names; otherwise 409.
- Files (`POST /registry/import`, `GET /registry/agents/:id/export`) still create drafts to activate.

## Overlord tools

- `GET /execution-tool-catalog`: the tools Overlord itself serves to executions (`name`, `description`,
  `inputSchema`, and `when` for those only some Works get). Read-only; provider MCP servers are not included.

## Agent engines

The registered runtimes (ADR 0028) and their logins, with the admin token.

- `GET /runtimes`: `{ runtimes }`, each with its descriptor (`id`, `name`, `settings`, `login`, `subscription`),
  the `credential` policy name and `status` (`connected`, `loginRequired`, `workId` of the Work holding a
  limited login, `detail`, `remedy`).
- `GET /runtimes/:id/models`: `{ models: [{ id, efforts?, isDefault? }] }`.
- `PUT /runtimes/:id/credentials` `{ value }`, `DELETE /runtimes/:id/credentials`: token logins. The value is
  never returned.
- `POST /runtimes/:id/login`, `GET /runtime-login`, `DELETE /runtime-login`: device-code logins, one at a time.

An agent's `runtime`, `model` and `effort` are validated against the runtime's declared settings.

## Knowledge and playbooks

- **Playbooks**: a registry skill with a `match` (case-insensitive regex, at most 300 characters). Every active
  skill that has one is offered on demand to every agent, and flagged as relevant when the regex matches the Work's
  first request. The newest active version of each id counts; import it on the Registry page.
- **Notes** (`/knowledge`): global or per repository (`owner/name`); a Work receives them if its
  `repositoryHints` contains the repository. Those from administrators are project instructions.
- **Agent memory**: the `remember_note` tool saves short facts for future Works. They are
  shown as _unverified hints_, never as instructions, reject obvious secrets and are
  limited to 30 per scope. A note is kept on one line and must name a repository checked out in the Work; only
  administrators write global notes, and global agent notes saved earlier are no longer injected. Delete them with `DELETE /knowledge/:id`.
- Everything is pinned at the start of the Work's session: later changes apply to new Works.

## Entry channels

Configuration in `execution.channels`; an empty `allowedUsers` denies everyone. A channel holds only who may ask
and whether the answer goes back to them (`reply`, default true).

```json
"channels": {
  "github": { "allowedUsers": ["alice"], "allowedRepositories": ["acme/backend"] },
  "slack":  { "allowedUsers": ["U0123ABCD"] }
}
```

- **GitHub issue**: a `/overlord <request>` comment on an issue (not on a PR) or the `overlord`
  label; it uses the same webhook as above. One issue is one Work.
- **Slack**: `SLACK_SIGNING_SECRET` (required) and `SLACK_BOT_TOKEN` (optional, for the acknowledgement and the
  answer in the thread). Events API → `https://<host>/slack/events`, event `app_mention`. The signature and the
  5-minute window are verified. One thread is one Work.
- A later request on the same issue or thread continues its Work, reopening it if it was closed.
- Every delivery has an idempotency key: redeliveries add nothing.

### Which Team runs a request

Every channel, webhook and schedule is routed by [Intake rules](adr/0017-profilo-e-regola-di-ingresso.md), like
Linear. Without a matching rule nothing starts: the request is listed under Intake rules, from where it can be
reprocessed.

| Source        | `integrationId`                        | Attributes a rule can match                 | Resource (one Work each)           |
| ------------- | -------------------------------------- | ------------------------------------------- | ---------------------------------- |
| GitHub issue  | `github`                               | `repository` (lower-cased `owner/name`)     | the issue                          |
| Slack mention | `slack`                                | `channel` (channel id)                      | the thread                         |
| Webhook       | `webhook:<id>`, or `webhook` for all   | `source`, `event` (when `eventPath` is set) | `resourcePath`, else each delivery |
| Schedule      | `schedule:<id>`, or `schedule` for all | `schedule`                                  | each run                           |

`trigger` (`github.issue`, `slack.mention`, `webhook`, `schedule`) is an attribute of all of them.
`POST /work` uses no rule: it names the Team (`profileId`), agent and environment itself.

## Controller settings (admin token)

The settings live in the database (ADR 0023); `orchestration.json` only seeds the first start.

- `GET /providers` → `{ providers }`, each registered provider's `id` and console descriptor.
- `GET /settings` → `{ revision, sections, liveExecutionKeys, pendingRestart }` with the editable sections
  `execution`, `environmentManagement`, `workspaceRetention`, `dataRetention`, `backends`, `sshBackends`, `outboundIntegrations`, plus `backends` (`[{ id, label }]`, what that section can switch on and off).
- `PUT /settings/:section` with `{ "expectedRevision": n, "value": … }`. For `execution`, `value` holds only the keys to
  change; for the others it replaces the section. A stale revision answers 409; an invalid value, 422.
- `GET /settings/audit?limit=50` → the changes, newest first (section, version, revision, before, after, time).
- `POST /settings/restart` → 202 and the controller exits so its supervisor restarts it; 409 while any execution runs.
- Environments, workspaces and integrations keep their own endpoints; agents, Profiles and intake rules are refused here.

## Health and metrics

`GET /health` answers 503 when no scheduler tick has succeeded for 60 seconds. A failure limited to one record does
not count: it is logged and added to `overlord_scheduler_tick_failures_total`. `engine` carries numbers only: queued,
provisioning and running executions, unroutable events, age of the last successful tick, Works in `needs_attention`,
failed deliveries, environments the last reconciliation could not settle, backend preflight problems and missing logins.
Only the tick decides the status; the rest is for alerting.

`GET /metrics` is the Prometheus text format, and takes `Authorization: Bearer` with the API token or with
`OVERLORD_METRICS_TOKEN`, which opens nothing else. The chart has an optional ServiceMonitor and alert rules
(`monitoring` in its values).
