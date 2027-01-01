# Overlord manual

Overlord is a personal software factory. It takes requests from Linear, GitHub, Slack, webhooks, schedules
and its own console. It turns each request into a **Work**, plans it, and has coding agents (Codex, Claude Code)
carry it out in isolated environments. The result is a pull request, a reply or a document, and whoever asked
stays in control at the steps they choose.

```mermaid
flowchart LR
  subgraph Sources
    L[Linear issue or comment]
    G[GitHub PR feedback]
    S[Slack mention]
    H[Webhook or schedule]
    C[Console]
  end
  Sources --> I[Intake rule + Team]
  I --> W[Work]
  W --> P[Requirements and plan]
  P --> T[Tasks run by agents<br/>in isolated environments]
  T --> R[Pull request, reply]
  R -. review, failing checks .-> W
```

## Where to start

| You want to                                   | Read                                                                             |
| --------------------------------------------- | -------------------------------------------------------------------------------- |
| Understand the moving parts                   | [Concepts](concepts.md), then [Architecture](architecture.md)                    |
| See what happens to a request, step by step   | [How a Work runs](work-lifecycle.md)                                             |
| Install it                                    | [Docker Compose](install-compose.md) or [Kubernetes](install-kubernetes.md)      |
| Get a first Work done                         | [Getting started](getting-started.md), then [Using Overlord](using-overlord.md)  |
| Decide who does the work and how much you approve | [Agents](agents.md), [Teams and intake](teams-and-intake.md)                 |
| Give agents the right tools and images        | [Environments](environments.md)                                                  |
| Connect Linear, GitHub and Slack              | [Credentials](credentials.md), [Webhooks and schedules](webhooks-and-schedules.md) |
| Know what can be configured, and where        | [Configuration](configuration.md) and its references                             |
| Keep it safe and running                      | [Security](security.md), [Operations](operations.md)                             |
| Script it                                     | [API](api.md)                                                                    |

## What you configure, and where

Almost everything is set from the console and stored in the controller's database, so a change needs no file
edit and most apply without a restart. Only the few things the controller needs before it can open its
database come from the environment or the Helm chart. [Configuration](configuration.md) explains the three
layers and links the references generated from the code:

- [Settings reference](reference/settings.md): every setting section and field, with its default and limits.
- [Helm values reference](reference/helm-values.md): every value of the chart.

## Words used here

The manual uses the project's vocabulary: a **Work** is the unit of work tied to one request, a **Task** is a piece of
a Work small enough for one agent session, a **Team** (Profile) decides how a Work runs, an **Execution backend**
hosts the environments. [Concepts](concepts.md) defines them all.
