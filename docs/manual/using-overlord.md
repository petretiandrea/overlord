# Using Overlord

Start the services with [Compose](install-compose.md). Open http://127.0.0.1:3000/ and enter the admin token.

## Manual start

On the Board press **New Work**, describe the request and choose:

- Team: how the Work is run (approvals, parallel Tasks, budget). Optional; it preselects agent and environment.
- Agent: reusable instructions and model, configured under Agents.
- Environment: image and backend with the necessary tools.
- Reference repositories: optional, more than one is allowed. The agent searches the GitHub App catalog and adds
  checkouts during the Work.
- File space: shown only when more than one is compatible.

Press Start Work. The new Work appears on the same Board as Linear requests.
You do not need to choose a delivery type: state in the request whether you want analysis, changes, a PR or
updates. Recurring Works are configured as schedules (see [webhooks and providers](webhooks-and-schedules.md)).

Open a Work to see the conversation, requirements, plan, Tasks, verification and confirmed links, and to approve
what waits for you. The absence of verification does not mean it passed.
Continue conversation sends a message in the same context. While running, it is queued for the next turn.
Manage Work allows retrying after an error, closing or interrupting. Reopen Work keeps files and conversation.

## Linear

Connect Linear in Integrations and add an Intake rule in Settings → Triggers ([Triggers](teams-and-intake.md)).
An issue delegated to the bot or a mention in project comments produces a Work in the same engine.
Multiple sessions of the same issue resume the same Work.
No rule, or ambiguous rules: no agent starts; the request is listed in Settings → Triggers for reprocessing.

## Files and environments

Settings → Repositories → Work Files shows the Work folders: more Works produce more folders.
Available shows ready files, Archived shows preserved files, All combines both categories.
Stopping an environment does not delete files. The archive is restored when the Work restarts.
Definitions and running environments are in Settings → Environments.
