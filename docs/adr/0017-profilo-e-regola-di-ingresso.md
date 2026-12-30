# 0017 Profile and Intake rule replace the Binding

Status: accepted (design v3, section 4). The console calls a Profile a "Team".

## Context

A `Binding` does four jobs at once: it says when an event starts a Work (`match`: project, team,
attributes, with `priority`), which agent runs it (`agentId`), where (`workspaceId`,
`environmentId`) and under which policies (`policies`, `repositoryHints`). The result is copied whole
into the Work as a `RouteSnapshot` (`bindingId`, `bindingVersion`, agent, workspace, environment,
policies) and does not change while the Work runs. In the factory the agent is chosen per Task from
the registry (ADR 0019), the environment follows the repository, and the owner's trust (autonomy,
budget) is a policy that must be changeable on a running Work and reusable across entry points,
including manual starts that never pass through a Linear rule.

## Decision

1. **Two objects replace the Binding.**
   - **Intake rule**: only _when_ an event starts a Work and _which Profile_ applies. Fields: integration,
     match (project, team, attributes), priority, enabled, profile id. Nothing else.
   - **Profile**: a named, reusable set of working policies. Fields: autonomy per step (ADR 0016),
     budget, allowed agents (ids or roles), default coordinator agent, default environment, and
     per-repository overrides of these.
2. **Precedence.** Among enabled rules that match an event, the most specific wins (project before
   team before attributes), then higher `priority`; unchanged from the Binding. A manual start from the
   console chooses a Profile directly and skips rules.
3. **Agent per Task, not per route.** The route no longer fixes an agent. A Task uses the agent the plan
   proposes (ADR 0019), restricted to the Profile's allowed agents; with none proposed it uses the
   coordinator.
4. **Environment follows the repository.** A Work has one environment, chosen when it is routed: the
   environment override of its reference repositories, else the Profile default.
   - Overrides that disagree make the event unroutable. A repository without an override accepts any.
   - A manual start that names an environment other than the one a reference repository requires is
     refused.
   - A repository attached during the Work that requires another environment is refused: the owner starts
     a new Work with it as a reference repository.
5. **Workspace is not chosen.** Workspaces are an execution detail (ADR 0015); the Profile does not
   name one.
6. **Snapshot versus live.** At start the Work records the Profile id and version it uses. Autonomy and
   budget are read live from the Profile's current version, so the owner can raise a budget or change a
   step's mode on a running Work. Allowed agents and environment are fixed at start. Routing (which rule
   matched) is recorded for audit and never re-evaluated.
7. **Repository hints** move to the Intake rule as a hint of which repositories a Work likely needs.

8. **Every source is routed the same way.** GitHub issues, Slack, webhooks and schedules are built-in
   integrations (`github`, `slack`, `webhook:<id>`, `schedule:<id>`); their configuration holds no agent,
   environment or Profile. The request may name repositories, added to the rule's hints.

## Consequences

- `Binding`, `RouteSnapshot.bindingId/bindingVersion`, `route.agent`, `route.workspace`,
  `route.environment` and `snapshotBinding` are redesigned; there is no migration (new project).
- The same trust can be reused by many rules, and a manual start needs no rule.
- More concepts to explain (two instead of one), in exchange for each having one reason to change.
- Changing a Profile affects running Works for autonomy and budget only; an in-flight change of agents or
  environment needs a new Work.
