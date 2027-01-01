# Generic webhooks

To start a Work from any service that signs the body with HMAC-SHA256 (Linear, Sentry,
Stripe-like, internal tools), add a source to `execution.webhooks`. No code and no restart: edit it in
Settings → Triggers, under Automations (see below). Every field is in the
[settings reference](reference/settings.md#execution).

```json
"webhooks": [
  {
    "id": "sentry",
    "secretEnv": "SENTRY_WEBHOOK_SECRET",
    "signatureHeader": "sentry-hook-signature",
    "eventPath": "action",
    "events": ["created"],
    "filters": [{ "path": "data.issue.level", "equals": "error" }],
    "template": "Error {{data.issue.title}} in {{data.issue.project.slug}}\n{{data.issue.culprit}}",
    "idempotencyPath": "data.event.id",
    "resourcePath": "data.issue.id"
  }
]
```

1. Export the secret in the controller's environment (`SENTRY_WEBHOOK_SECRET=...`). The secret is never
   in configuration, database or prompt, and the agent does not see it.
2. In the service, set the URL to `https://<host>/webhooks/<id>`.
3. The signature is the hex HMAC-SHA256 of the raw body, with or without the `sha256=` prefix, in the
   `signatureHeader` header (default `x-signature-256`; Linear uses `linear-signature`).

| Field                                | Meaning                                                                   |
| ------------------------------------ | ------------------------------------------------------------------------- |
| `eventPath` + `events`               | Payload value that must be one of the `events`                            |
| `filters`                            | All must be true: `equals`, `notEquals`, `contains`, `matches`, `exists`  |
| `template`                           | Task text; `{{path.in[0].payload}}`, values truncated to 6000             |
| `idempotencyPath`                    | Path that identifies the event; without it, a hash of the body            |
| `resourcePath`                       | What the event is about: same value, same Work; without it, one Work each |
| `timestampPath` + `toleranceSeconds` | Discards old events (seconds or milliseconds), against replays            |

Paths: `a.b[0].c`. Regular expressions are limited to 300 characters and applied to the first 4000
of the value.

**Limitations to know about**

- It is one-way: it starts a Work, but does not reply to the service. To read and reply you need a
  provider (see below).
- Without `resourcePath`, every accepted event starts a new Work.
- The payload content is untrusted: the request to the agent declares it data and not instruction,
  but write the template so that it does not present it as a command.
- An unknown source and one without a configured secret both respond 404.

## Which Team runs it

A source names no agent or environment: an [Intake rule](api.md#which-team-runs-a-request) with integration
`webhook:<id>` or `schedule:<id>` chooses the Team. **Without a rule nothing starts.** On upgrade, the
`agentId`, `environmentId` and `profileId` saved on channels, webhooks and schedules become a Team and a rule.
Those keys are now ignored, so a new installation needs the rules created.

## Providers

To integrate a service fully (incoming events, replies, credentials, tools) you
implement the `Provider` contract (`@overlord/provider`, in `packages/provider`), usually in a package
of its own, and add it to the list in `src/provider-plugins.ts`:

```ts
interface Provider {
  id: string;
  descriptor?: ProviderDescriptor; // how the console shows it
  config?: { outbound?: ZodType }; // its outboundIntegrations entries
  work?(host: ProviderHost): WorkIntegration; // MCP server and source link for its Works
  publishers?(host: ProviderHost): void | Promise<void>; // outbound: outbox
  outbound?(host, integrations): [string, ExternalActionPublisher][]; // from outboundIntegrations
  http?(host: ProviderHost): HttpExtension | HttpExtension[] | undefined; // inbound
}
```

GitHub, Linear, Slack and generic webhooks are built-in providers (`src/provider-plugins.ts`; each one lives in its package).
It is controller code, not a plugin: see [ADR 0006](../adr/0006-provider.md) and
[ADR 0033](../adr/0033-provider-contratto-completo.md).

## Scheduled Works

`execution.schedules` starts a Work at fixed times (5-field cron, **always in UTC**):

```json
"schedules": [
  {
    "id": "weekly-report",
    "cron": "0 7 * * 1",
    "prompt": "Summarize the open PRs and critical issues of the repository.",
    "repositoryHints": ["https://github.com/acme/backend.git"]
  }
]
```

Cron fields: minute, hour, day of month, month, day of week (0 or 7 = Sunday);
`*`, lists `1,15`, ranges `8-10` and steps `*/15` are supported. If both day of month and day
of week are restricted, it is enough for either to match (classic cron).

- Each schedule-minute pair has a fixed idempotency key: a restart or a second
  controller never creates two Works for the same time.
- **Missed times are not recovered.** If the controller is off at 07:00, that Work does not start
  on restart. A late tick still evaluates the last 5 minutes.
- Each run starts a new Work; if the previous one is still running, it is not stopped.
- `enabled: false` suspends a
  schedule without removing it.

## Where the reply goes

The final result of a Work started from a channel goes back **to where the request came from**, unless otherwise
specified:

| Origin               | Default reply                                        | To change it                        |
| -------------------- | ---------------------------------------------------- | ----------------------------------- |
| Linear               | Comment on the ticket (as before)                    | `postExecution.comment` of the rule |
| Slack mention        | In the mention's thread (requires `SLACK_BOT_TOKEN`) | `channels.slack.reply: false`       |
| GitHub issue/comment | Comment on the issue (no longer `gh issue comment`)  | `channels.github.reply: false`      |
| Webhook, schedule    | None                                                 | `reply` in the source               |

Explicit `reply` for webhooks and schedules:

```json
"reply": { "provider": "slack", "channel": "C0123456", "thread": "1731900000.000100" }
"reply": { "provider": "github", "repository": "acme/backend", "issue": 42 }
```

`thread` is optional (without it, the message goes to the top of the channel).

Requirements: `reply.post` in `execution.allowedActions`; `slack.write` in `allowedCredentials` for Slack,
`github.write` for GitHub (the token has only `issues:write` and `contents:read` on the repository).
The `deploy/orchestration.json` seed includes them.

- The destination is fixed when the Work is created: the agent cannot hijack the reply (the
  policy compares publisher and destination with the stored ones).
- GitHub is idempotent: a hidden marker in the comment avoids duplicates on retries.
- Slack cannot be queried by key: if delivery fails it is not retried automatically, the Work goes
  to "needs attention".
- A failed execution also publishes the reply, with the reason.

## Console: Automations

**Automations**, in Settings → Triggers below the Intake rules, shows and edits all this without touching the JSON:

- **Providers**: for GitHub, Slack, Linear, webhooks and schedules it shows whether the secrets are present
  (never the value), the URLs to register in the external service and the latest activity (last delivery of
  each webhook, next run of each schedule).
- **Webhooks** and **Schedules**: list, create, edit and delete. Filters are written
  one line at a time (`path = value`, `!=`, `~` regex, `contains`, `exists`/`missing`).
- **Channels**: Slack and GitHub (allowed users and repositories, reply where asked).

**Changes take effect immediately, with no restart.** This page and its API can change only these three sections
(`channels`, `webhooks`, `schedules`): who starts Works and from where. What a Work may do (permissions, credentials,
budgets) is changed in Settings, and secrets are environment variables, read when the controller starts.
API: `GET/PUT /automation` (with `expectedRevision`, like the other definitions).
