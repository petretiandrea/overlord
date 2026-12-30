# Triggers: what starts a Work

**Agents** defines who does the work: name, engine, instructions and model. A repository does not belong to an
agent. **Teams** defines how a Work is run: coordinator, allowed agents, default environment, autonomy per step
and budget. **Intake rules** say which events start a Work and which Team runs it.

1. Connect the Linear organization in Integrations.
2. Connect the GitHub App if the agent must work on code. Settings → Repositories shows the accessible catalog,
   with no mandatory registration.
3. Create a Team under Teams.
4. In Settings → Triggers, add an Intake rule: entry point, optional project or team, priority and Team.

An issue assigned to the bot has the `trigger` attribute `linear.issue`; a mention in a project comment has
`linear.project-comment`. GitHub, Slack, webhooks and schedules are routed the same way
(see the [API](../api.md#which-team-runs-a-request) and [webhooks](webhook.md)).

When the Linear session is created, besides the title, description and comments that Linear already sends, the Work also receives
what surrounds the issue: parent issue, sub-issues (with status), relations (blocks, related),
attached and project documents, attached links and labels. It is context text, declared as data and not
as instructions, limited to about 12,000 characters (3,000 per document, at most 25 sub-issues). If Linear
does not respond within 4 seconds or returns an error, the Work starts anyway without this context. It applies only to the
first message, not to later replies in the session.

### What Linear shows while the Work runs

Linear works out the state of an agent session from the last thing the agent said, so Overlord says the right thing at each point
(it needs the `linear.write` credential, and does nothing without it):

- **When the Work starts**, the issue moves to the team's first _started_ state (unless it is already started, completed or
  canceled) and Overlord becomes its delegate when nobody is.
- **The plan** appears as the session's plan: one line per Task, shown as pending, in progress or done. A failed Task is shown as
  canceled with the reason, since it waits for a retry. The plan is replaced as a whole whenever a Task changes.
- **When a step waits for you** (requirements, plan or publishing, as the Profile's autonomy says), the session asks the question
  and waits, with two buttons: _Approve the plan_ and _Reject the plan_. They send the same `/approve plan` and `/reject plan`
  you can type, which only the Profile's approvers may do. The question comes after the agent's last message, never before it.
  A Work started from a comment has no session, so the question is a comment.
- **While it runs**, a tool that takes a while is named (for example `npm test`) and a run that has been quiet for eight minutes says
  it is still working, both until the next message replaces them. Without this Linear marks a quiet session as stale after half an hour.
- **A pull request** is set as the session's link too, so Linear shows it as the result of the work.

Answering an approval no longer ends the session: the Work goes on after a decision.

A rule with no project or team covers everything from its entry point. Project takes precedence over team, then
attributes; on a tie the higher priority wins. A complete tie blocks the start: fix the rules and reprocess the
request from "Requests without a rule" in Settings → Triggers.
A disabled agent receives no new Works.

A manual start from the Board chooses the Team, agent and environment itself and uses no rule.
A follow-up continues the same Work with the route it started with. The Team's autonomy, budget and parallelism
are read live; other changes apply to new Works.

[Implemented design](design-v2.md).
