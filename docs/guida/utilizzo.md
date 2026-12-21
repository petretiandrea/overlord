# Using Overlord

Start the services with [Compose](../compose.md). Open http://127.0.0.1:3000/ and enter the admin token.

## Manual start

In Agents, configure instructions and model. In Works, describe the request and choose:

- Agent: reusable instructions and model.
- File space: persistent storage, independent of repositories. Configuration is available in Work files.
- Reference repositories: optional, more than one is allowed. The agent searches the GitHub App catalog and adds checkouts during the Work.
- Environment: image and backend with the necessary tools.

Press Start Work. The new Work appears in the same list as Linear requests.
Repositories and file space are optional; compatible storage is chosen automatically.
You do not need to choose a delivery type: state in the request whether you want analysis, changes, a PR or updates.
No future scheduling or recurrence is available.

Select a Work to see the conversation, plan, verification and confirmed links. The plan is updated by the agent for multi-step tasks;
verification shows recorded checks with command and result. The absence of verification does not mean it passed.
Continue conversation sends a message in the same context. While running, it is queued for the next turn.
Manage Work allows retrying after an error, closing or interrupting. Reopen Work keeps files and conversation.

## Linear

Configure the connection in Connections and the event/agent/file/environment link in Linear Rules.
An issue delegated to the bot or a mention in project comments produces a Work in the same engine.
Multiple sessions of the same issue resume the same Work.
No rules, or ambiguous rules: no agent starts; the request appears in Linear Rules for correction and reprocessing.

## Files and environments

Work files shows the Work folders: more Works produce more folders.
Available shows ready files, Archived shows preserved files, All combines both categories.
Stopping an environment does not delete files. The archive is restored when the Work restarts.
Definitions and running environments are on the Environments page.
