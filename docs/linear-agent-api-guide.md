# Linear Agents integration for Overlord

Operational guide for the Linear adapter. The Overlord core stays independent: it receives requests, runs tasks in a Dev Container and publishes events. The adapter translates `AgentSessionEvent` into tasks and Overlord events into `AgentActivity`. Linear for Agents is still in **Developer Preview**: verify the schema and SDK when the version changes. [Getting Started](https://linear.app/developers/agents)

## Interaction contract

- Visible agent identity, immediate acknowledgement, readable status, stop respected, final responsibility human. Do not attribute to the agent the human ownership of the task. [AIG](https://linear.app/developers/aig)
- Linear creates an `AgentSession` when a user mentions the agent or delegates an issue to it. Visible states: `pending`, `active`, `error`, `awaitingInput`, `complete`, `stale`; Linear derives them from the last activity. Overlord must not manage session state directly. [Developing the Agent Interaction](https://linear.app/developers/agent-interaction)
- Delegation sets `Issue.delegate`, not `assignee`: the human assignee keeps responsibility. The `app:assignable` scope enables delegation; `app:mentionable` enables mentions. [Getting Started](https://linear.app/developers/agents)

## Installation and tokens

1. Create a Linear OAuth application, configure the callback URL and a public HTTPS webhook. Enable **Agent session events**; **Inbox notifications** and **Permission changes** are optional. The app's name and icon become the agent identity. [Getting Started](https://linear.app/developers/agents), [Webhooks](https://linear.app/developers/webhooks)
2. Send a workspace admin to `https://linear.app/oauth/authorize` with `response_type=code`, `client_id`, `redirect_uri`, `state`, the minimum necessary scopes and `actor=app`. `actor=app` installs the app as a workspace actor; it cannot request `admin`. `actor=application` is the earlier mode. [Getting Started](https://linear.app/developers/agents), [OAuth actor authorization](https://linear.app/developers/oauth-actor-authorization)
3. Verify `state` at the callback. Exchange `code` with a POST `application/x-www-form-urlencoded` to `https://api.linear.app/oauth/token`; store `access_token`, `refresh_token`, expiry and organization. The access token lasts 24 hours; refresh before expiry, saving the new refresh token. [OAuth 2.0 authentication](https://linear.app/developers/oauth-2-0-authentication)
4. Isolate credentials by `organizationId`; associate each session with its installation. OAuth revocation arrives as an `OAuthApp`/`revoked` webhook: delete or disable the credential and the related pending work. [Interaction Best Practices](https://linear.app/developers/agent-best-practices), [Webhooks](https://linear.app/developers/webhooks)

## Receiving webhooks

### Linear tools for the agent

In runs coming from Linear, Codex receives the `overlord_linear` MCP. A temporary token identifies the session and is revoked at the end of the run; the OAuth token stays in the adapter on the host. Allowed tools: `get_current_issue` (includes team states), `create_issue` in the current team (optionally under the current issue), `update_current_issue` for title/description/state, `add_current_issue_comment`. Ordinary replies go through `AgentActivity`.

- Read the **original bytes** of the body; verify the HMAC-SHA256 in `Linear-Signature` with the signing secret, compare in constant time, check the timestamp within about 60 seconds. The `Linear-Timestamp` header and the JSON field `webhookTimestamp` are documented; use a consistent reference. `Linear-Delivery` identifies the delivery, so use it for persistent deduplication. Verify `organizationId` and the app/installation before routing. [Webhooks](https://linear.app/developers/webhooks), [SDK Webhooks](https://linear.app/developers/sdk-webhooks)
- Persist the event in the inbox before responding `HTTP 200`, then process it outside the request handler. Respond within **5 seconds**; Linear retries failed deliveries up to three times with documented backoff. [Webhooks](https://linear.app/developers/webhooks), [Developing the Agent Interaction](https://linear.app/developers/agent-interaction)
- Process `AgentSessionEvent` in order per session. `created` → new loop; use `promptContext` (issue, comments, guidance) or the structured fields `agentSession.issue`, `comment`, `previousComments`, `guidance`. `prompted` → append `agentActivity.body` to the conversation. These events only reach the recipient agent. [Developing the Agent Interaction](https://linear.app/developers/agent-interaction)
- In the test workspace, a mention in a project comment arrives as `AppUserNotification/projectCommentMention`, not as `AgentSessionEvent`. Linear rejects `agentSessionCreateOnComment` for that comment with `Comment must be on an issue`; so this surface uses the Overlord conversational session and replies in the project comments. If the agent requires a workspace, the adapter creates an issue in the project and calls `agentSessionCreateOnIssue`; from there the native Agent Session lifecycle continues. Mentions/delegations on issues remain the standard flow. [Developing the Agent Interaction](https://linear.app/developers/agent-interaction)
- On receiving `created`, emit a `thought` or set an external URL within **10 seconds**, otherwise the UI flags the agent as unresponsive. Later activities can arrive within **30 minutes**; the `stale` state is recoverable with a new activity. [Developing the Agent Interaction](https://linear.app/developers/agent-interaction), [Interaction Best Practices](https://linear.app/developers/agent-best-practices)

## Session and activities

| Overlord event | Linear operation | Note |
| --- | --- | --- |
| task accepted | `agentActivityCreate` with `thought` | Quick acknowledgement, before clone/container. |
| useful progress | `thought` or `action` | `action` requires `action`, `parameter`; `result` optional. |
| input required | `elicitation` | Can use the `auth` or `select` signal. |
| final result | `response` | Linear also creates a comment in the thread. |
| final error | `error` | Explain the error and the real state. |
| PR published | `agentSessionUpdate` with `externalUrls` | URL with `label`; the `externalUrls` field replaces the entire array. |

`agentActivityCreate` accepts `agentSessionId` and `content` with type `thought`, `action`, `elicitation`, `response` or `error`; `prompt` is written by the user, never by the agent. `body` supports Markdown. `thought`/`action` can be `ephemeral`. [Developing the Agent Interaction](https://linear.app/developers/agent-interaction)

Overlord sends persistent activities for worktree preparation, Dev Container provisioning, Codex startup, verification and cleanup. During a long `devcontainer up` it sends an update every 30 seconds. Codex events become synthetic actions: file changes, tests, commit, push and PR. Commands, output, tokens and host paths are not copied into the activity; generic actions are limited to one every 15 seconds. After cleanup of a finished task, the last activity keeps a `response` or `error` type consistent with the result, avoiding a Linear session that appears to be still active.

Rebuild history from `agentSession.activities`, not from editable comments: activities are snapshots of the original input. Also keep a local ID/order for task idempotency. [Interaction Best Practices](https://linear.app/developers/agent-best-practices)

When human delegation starts an implementation and the issue is not already `started`, `completed` or `canceled`, Linear recommends moving it to the first `started` workflow state by position. If the agent implements without `Issue.delegate`, set itself as delegate; for delegation from automation keep triage and leave assignment to a human. These are product recommendations, to be applied only with an explicit project policy. [Interaction Best Practices](https://linear.app/developers/agent-best-practices)

## Signals

- `prompt` with `signal: "stop"` → stop execution and any further actions immediately. After stopping, send **one** final `response` or `error` activity to confirm. Do not resume without a new clear signal. [Signals](https://linear.app/developers/agent-signals), [AIG](https://linear.app/developers/aig)
- `elicitation` with `signal: "auth"` and `signalMetadata.url` → account linking; `userId` and `providerName` optional. On completion, resume with a `thought`. [Signals](https://linear.app/developers/agent-signals)
- `elicitation` with `signal: "select"` and `signalMetadata.options` → guided choice. The reply arrives as a normal `prompt`; the user can also reply with free text. [Signals](https://linear.app/developers/agent-signals)

## SDK or manual GraphQL?

**Choice for Overlord: `@linear/sdk` inside the adapter**, without importing it into the core. The SDK exposes a typed schema, accepts OAuth access tokens, offers `createAgentActivity`, access to activities and `LinearWebhookClient` for webhooks. It also supports raw GraphQL queries when the Developer Preview API precedes a typed helper. The core's independence depends on the `LinearAdapter → Coordinator` boundary, not on the HTTP client used inside. [SDK Getting Started](https://linear.app/developers/sdk), [Developing the Agent Interaction](https://linear.app/developers/agent-interaction), [SDK Webhooks](https://linear.app/developers/sdk-webhooks), [SDK Advanced Usage](https://linear.app/developers/advanced-usage)

Initial manual GraphQL was a shortcut to minimize dependencies, **not** an SDK limitation. Now the [Linear client](../packages/linear/src/client.ts) uses the SDK for activities, sessions, organization and URLs; the adapter keeps a narrow local interface. The OAuth token exchange still uses a form POST per the documentation; Express HTTP reads raw bytes and verifies the HMAC before putting webhooks in the inbox. These parts must respect timeouts, deduplication and immediate stop, regardless of the GraphQL client. Credentials, inbox, outbox and mapping stay in the `packages/linear/` package; core and server contain no Linear logic. Mapping is configured from `/setup` and persisted in SQLite. For endpoints not covered by the SDK, use `linearClient.client.rawRequest(...)` with a targeted query. [SDK Advanced Usage](https://linear.app/developers/advanced-usage), [Webhooks](https://linear.app/developers/webhooks)

## Verification of the current adapter

These entries describe code at the time of writing; **the guide does not declare the live integration complete**.

Recommended order of work: (1) test real `created`, `prompted` and `prompt` webhooks with `signal: "stop"`; (2) add activities reconstruction and installation revocation; (3) apply optional policies for delegate, workflow and elicitation. `stop` is a signal on a `prompt` activity received in the `prompted` webhook, not a third webhook action. [Developing the Agent Interaction](https://linear.app/developers/agent-interaction), [Signals](https://linear.app/developers/agent-signals)

- `packages/linear/src/client.ts` uses the SDK for GraphQL; `http.ts` uses Express with a raw parser on the webhook route and verifies the HMAC and the `Linear-Signature`, `Linear-Timestamp`, `Linear-Delivery` headers. `adapter.ts` coordinates events; `store.ts` persists credentials, inbox and outbox in its own tables. `src/server.ts` mounts optional routers without importing Linear. The `LinearWebhookClient` helper is available, but a dedicated handler preserves control over persistence before the 200 and synchronous stop. [Webhooks](https://linear.app/developers/webhooks), [SDK Webhooks](https://linear.app/developers/sdk-webhooks)
- `created` publishes a `thought` before starting the task, but a restart, token refresh or retry can exceed the 10-second window. It needs to be measured from webhook delivery and with an end-to-end test. [Interaction Best Practices](https://linear.app/developers/agent-best-practices)
- `prompted` uses only the body of the latest webhook; there is no re-reading of `AgentActivity` to rebuild immutable history after a restart or out-of-order delivery. [Interaction Best Practices](https://linear.app/developers/agent-best-practices)
- The adapter subscribes to `AppUserNotification` in addition to `AgentSessionEvent`. It handles `projectCommentMention` with the conversational platform; it ignores `issueCommentMention` as a direct trigger so as not to duplicate the native session. Creating an issue from a workspace request requires a single team associated with the Linear project. An already installed app must update its webhook subscription to receive `AppUserNotification`. The adapter does not handle `OAuthApp`/`revoked` or `PermissionChange`; revocation must be handled before reliable multi-workspace installations. [Interaction Best Practices](https://linear.app/developers/agent-best-practices)
- The adapter also subscribes to `Issue` data-change webhooks. An issue moved to a `completed` state completes its Work, once the running execution and its pending deliveries are over (the agent often marks the issue Done itself before its run ends); a `canceled` state cancels the Work. Other updates, and issues without a Work, are ignored. New input after Done clears the pending close. An already installed app must add **Issues** to its webhook subscription in the Linear app settings, or these events never arrive.
- `setExternalUrls` uses `addedExternalUrls` → the PR URL is added without replacing existing resources. [Developing the Agent Interaction](https://linear.app/developers/agent-interaction)
- Missing: workflow state/delegate update, `elicitation`, `auth`/`select` signals. The first two require policy; the last ones become necessary when Overlord asks for input or account linking. [Interaction Best Practices](https://linear.app/developers/agent-best-practices), [Signals](https://linear.app/developers/agent-signals)
