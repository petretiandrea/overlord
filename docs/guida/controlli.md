# Controls and advanced agents

Configuration under `execution`, kept in the database and edited from the console (Settings). A saved change
applies without a restart, to Works already open too: permissions, credentials, budget, limits (`maxConcurrent`,
timeouts, attempts), `allowNetworkEgress` and `enabled`. Running executions are not interrupted: one already running
with network access keeps it until it ends, and with `enabled` off no new execution starts
([ADR 0023](../adr/0023-impostazioni-nel-database.md)).

## Setup and verification

They are defined in the environment blueprint (`setup`, `verify`): see [Environments](ambienti.md).
What remains here is the publication criterion:

```json
"execution": { "requireVerification": true }
```

- **`run_verification {checkoutId}`**: Overlord runs the `verify` commands and records on the
  Work the result, outcome and commit SHA (`source: "overlord"`), not self-declared by the agent.
  The commands run on a fresh local clone of the checkout's `HEAD`, after the `setup` commands, and the clone is
  then deleted: uncommitted, untracked and ignored files cannot make a commit pass, submodules are not
  initialised unless `setup` does it, and files the checks write do not reach the checkout.
- **`requireVerification`** (a field of the Work's Profile, set on the Rules page): `create_pull_request` is denied until every command has passed
  on the **latest commit** and the tree is clean.
- Limitation: native `git push` and `gh pr create` do not go through the gate. To block them you need
  the `publish` step in `approve` mode (denies the tokens) and, above all, branch protection on GitHub.
- Commands come only from the admin configuration, never from the model.

## Plan approval

Set the `publish` step of the Work's Profile to `approve` (autonomy per step, [ADR 0016](../adr/0016-autonomia-per-passo.md)); the console edits it on the Rules page. `auto` (the default) publishes alone and `off` never publishes.

With `approve` the agent has no tool to ask: it says that publishing needs your approval and ends the turn. Until
you decide, managed push, managed PR and the **GitHub token for native `git`/`gh`** are denied. The console shows
"Approve publishing" and "Reject publishing" on the Work (you can decide ahead of time), Linear accepts
`/approve publish` and `/reject publish [note]` from the Profile's approvers, and the API is
`POST /work/:id/decisions {step: "publish", decision, note}`, which starts the next turn. A rejection returns to the
agent with the note.

Limitation: approval governs **publication**, not local changes in the isolated workspace.

## Browser in the environment

An environment with `capabilities: ["exec", "browser"]` installs Playwright in its blueprint (see
[Environments](ambienti.md)). Agents receive the `playwright-mcp` MCP server (headless Chromium).
Screenshots go to `/workspace/.overlord/screenshots`; they are **not** uploaded to the Work or PR. If
the image does not contain `playwright-mcp`, the execution fails with `unsupported_capability`.

## Claude Code agent

On the Agents page choose "Claude Code" (models: `sonnet`, `opus`, `haiku`; no effort).

- Credential: paste it in **Connections → Claude Code** (token from `claude setup-token`). It is saved in the controller in a `0600` file, never in the DB/config, and is never returned by the
  API. Alternatively, the `CLAUDE_CODE_OAUTH_TOKEN` variable in the controller's environment (the saved
  credential takes precedence). `ANTHROPIC_API_KEY` is not supported (ADR 0009):
  with only the API key the readiness check says to set the OAuth token.
- `execution.allowedCredentials` must include `claude.login` (the seed contains it; already persisted
  configurations must be updated).
- The blueprint `base` must contain the CLI (`@anthropic-ai/claude-code`): rebuild
  `overlord-default:codex-node24` if it was created before this version.
- Same tools as Codex: repositories, Linear MCP, `gh`/Git with App token, plan and verification.
