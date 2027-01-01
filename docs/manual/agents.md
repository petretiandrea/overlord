# Agents

An **Agent** is a versioned entry of the registry, under Agents in the console: a name, an engine (Codex or Claude
Code), a model, instructions, skills and tools. Teams name one as their coordinator and list the others a Task may
use. Saving an agent creates a new version; a Work keeps the version it started with.

| Part          | What it is                                                                                       |
| ------------- | ------------------------------------------------------------------------------------------------ |
| Engine        | The agent runtime that reasons and edits code. Each needs its login, connected in Integrations ([Credentials](credentials.md)). |
| Instructions  | The agent's role and rules, added to Overlord's own base prompt.                                 |
| Skills        | Registry skills (Agents → Skills), imported from GitHub. A skill with a `match` is offered when a request matches it, and loaded only when the agent needs it. |
| Tools         | Overlord's MCP tools (repositories, plan, requirements, verification), Linear for Linear Works, Playwright with the `browser` capability. MCP servers from the registry are not delivered to agents. |

A disabled agent receives no new Works. An agent that lists something the controller cannot deliver cannot be
activated, and the readiness check of an environment says what is missing before a Work starts.

## Controls

Configuration under `execution`, kept in the database and edited from the console (Settings). A saved change
applies without a restart, to Works already open too: permissions, credentials, budget, limits (`maxConcurrent`,
timeouts, attempts), `allowNetworkEgress` and `enabled`. Running executions are not interrupted: one already running
with network access keeps it until it ends, and with `enabled` off no new execution starts
([ADR 0023](../adr/0023-impostazioni-nel-database.md)).

## Setup and verification

They are defined in the environment blueprint (`setup`, `verify`): see [Environments](environments.md).
The publication criterion, `requireVerification`, belongs to the Team.

- **`run_verification {checkoutId}`**: Overlord runs the `verify` commands and records on the
  Work the result, outcome and commit SHA (`source: "overlord"`), not self-declared by the agent.
  The commands run on a fresh local clone of the checkout's `HEAD`, after the `setup` commands, and the clone is
  then deleted: uncommitted, untracked and ignored files cannot make a commit pass, submodules are not
  initialised unless `setup` does it, and files the checks write do not reach the checkout.
- **`requireVerification`** (a field of the Work's Profile, set per Team, under Teams): `create_pull_request` is denied until every command has passed
  on the **latest commit** and the tree is clean.
- Limitation: native `git push` and `gh pr create` do not go through the gate. To block them you need
  the `publish` step in `approve` mode (denies the tokens) and, above all, branch protection on GitHub.
- Commands come only from the admin configuration, never from the model.

## Plan approval

Set the `publish` step of the Work's Profile to `approve` (autonomy per step, [ADR 0016](../adr/0016-autonomia-per-passo.md)); the console edits it under Teams. `auto` (the default) publishes alone and `off` never publishes.

With `approve` the agent has no tool to ask: it says that publishing needs your approval and ends the turn. Until
you decide, managed push, managed PR and the **GitHub token for native `git`/`gh`** are denied. The console shows
"Approve publishing" and "Reject publishing" on the Work (you can decide ahead of time), Linear accepts
`/approve publish` and `/reject publish [note]` from the Profile's approvers, and the API is
`POST /work/:id/decisions {step: "publish", decision, note}`, which starts the next turn. A rejection returns to the
agent with the note.

Limitation: approval governs **publication**, not local changes in the isolated workspace.

## Browser in the environment

An environment with `capabilities: ["exec", "browser"]` installs Playwright in its blueprint (see
[Environments](environments.md)). Agents receive the `playwright-mcp` MCP server (headless Chromium).
Screenshots go to `/workspace/.overlord/screenshots`; they are **not** uploaded to the Work or PR. If
the image does not contain `playwright-mcp`, the execution fails with `unsupported_capability`.

## Claude Code agent

On the Agents page choose "Claude Code" (models: `sonnet`, `opus`, `haiku`; no effort).

- Credential: paste it in **Integrations → Claude Code** (token from `claude setup-token`). It is saved in the controller in a `0600` file, never in the DB/config, and is never returned by the
  API. Alternatively, the `CLAUDE_CODE_OAUTH_TOKEN` variable in the controller's environment (the saved
  credential takes precedence). `ANTHROPIC_API_KEY` is not supported (ADR 0009):
  with only the API key the readiness check says to set the OAuth token.
- `execution.allowedCredentials` must include `claude.login` (the seed contains it; already persisted
  configurations must be updated).
- The blueprint `base` must contain the CLI (`@anthropic-ai/claude-code`): rebuild
  `overlord-default:codex-node24` if it was created before this version.
- Same tools as Codex: repositories, Linear MCP, `gh`/Git with App token, plan and verification.
