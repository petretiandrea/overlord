# 0033 A Provider declares its config, what its Works get and how the console shows it

## Context

ADR 0006 gave providers one contract for events and publishing. Linear stayed a special case: `main.ts`
and the work tools tested `integrationId.startsWith("linear:")` to decide on tools and MCP, the settings
listed `linear | github` outbound integrations and `github`/`slack` channels, and the console tested
provider names.

## Decision

`Provider` (`src/providers.ts`) also declares, all optional:

1. **`descriptor`**: data for the console (name, entry channel, intake choices), served by `GET /providers`.
2. **`config.outbound`**: the schema of its `outboundIntegrations` entries. The settings schema only requires
   `id` and `provider`; `ProviderRegistry.checkSettings` applies the provider's schema and refuses unknown
   providers and channels, on every save and at startup.
3. **`work(host)`**: which Works are its own and what they get: an MCP server (relayed at
   `/execution-mcp/<provider id>`, with the instructions the agent is given), the source item a pull request
   references, and the credential required to write back.

Registering the provider is the only step: the work tools, the agent runtimes, status sync and the console
derive from the registry.

## Consequences

- A provider id is stored in settings and Works and names its MCP server: it must not change.
- A channel's fields are the same for every provider (`reply`, `allowedUsers`, `allowedRepositories`).
- Still outside the contract: where a webhook or schedule posts its result (`reply`: Slack or GitHub), the
  guided setup pages under Integrations, and pull requests, which only GitHub publishes.
- As in ADR 0006, a provider is controller code, not a loadable plugin.

## Update: registration is the controller's (SBR-215)

A Provider whose integration the owner can see and change (Linear: one per organization) declares it with
`ProviderHost.register`; the controller saves it, or completes one saved by an older release. A Provider no
longer edits routing settings, so `ProviderWork` has no `configuration`. Built-in channel integrations
(Slack, GitHub, webhooks, schedules) are still not saved.
