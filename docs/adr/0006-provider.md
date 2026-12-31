# 0006 Providers: one contract, no wiring in the core

## Context

Linear, GitHub and Slack were hand-wired in `src/main.ts` (webhook, outbox publishers, intake).
Adding a service meant changing the composition root and several files, and there was no way to
receive events from an arbitrary service without writing code.

## Decision

Two levels, both inside the existing trust boundary.

1. **`Provider` contract** (`src/providers.ts`): a provider declares, all optional,
   - `publishers(host)`: registers the publishers used by the outbox (outbound side);
   - `http(host)`: exposes the inbound routes (webhook, OAuth).
     `ProviderHost` offers only what is needed (active policy, creating/continuing a Work,
     repositories, secrets from the environment, the publisher map). `main.ts` registers the
     providers and knows nothing more about them. GitHub, Linear, Slack and the webhook sources are
     built-in providers (`src/provider-plugins.ts`; each one lives in its package).
2. **Generic webhook sources** (`execution.webhooks`, `webhooks` provider): any service that signs
   the body with HMAC-SHA256 is added through configuration, without code. A source defines the
   secret (environment variable name), the signature header, a filter on payload paths, the task
   template and the idempotency key.

## Consequences

- The secret is never in configuration, the database or prompts; a missing secret and an unknown
  source both answer 404.
- The payload is untrusted text: the template is written by the administrator, substituted values
  are truncated, and the request tells the agent they are data, not instructions.
- A generic source is one-way: it starts a Work but does not reply to the service. Replying
  requires a provider (level 1), which also carries its own tools and credentials.
- A provider is controller code, not a loadable plugin: third-party extension stays out of scope
  until a trust model for external code is decided.
- Every event from a generic source starts a new Work: there is no grouping by resource.
