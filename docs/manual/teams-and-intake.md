# Teams and intake

Two things decide what happens to a request: an **Intake rule** says whether it starts a Work and which **Team**
runs it; the Team says how.

```mermaid
flowchart LR
  E[TriggerEvent<br/>integration, project, team, attributes] --> M{Intake rules<br/>most specific wins}
  M -- no match or a tie --> U[Requests without a rule<br/>Settings → Triggers, reprocess]
  M -- match --> T[Team]
  T --> W[Work<br/>coordinator, environment, autonomy, budget]
```

## Teams

A Team (a **Profile** in the API) is edited under Teams. A Work pins its Team when it starts; the autonomy, the
budget and the parallelism are read live, so a change applies to open Works too, and the rest applies to new Works.

| Field                    | Default           | Meaning                                                                                   |
| ------------------------ | ----------------- | ----------------------------------------------------------------------------------------- |
| `name`                   | required          | Shown in the console.                                                                     |
| `coordinator`            | required          | The agent that writes requirements and the plan, and runs a Work with no plan.           |
| `allowedAgents`          | `[]`              | Agents (or roles) a Task may be given. Empty: only the coordinator.                       |
| `defaultEnvironment`     | required          | The environment of its Works.                                                             |
| `autonomy`               | see below         | `auto`, `approve` or `off` for each step ([How a Work runs](work-lifecycle.md)).          |
| `approvers`              | `[]`              | People (as the provider names them, for example a Linear user id) who may approve from a chat. |
| `maxParallelTasks`       | `2`               | Tasks of one Work running at the same time.                                               |
| `requireVerification`    | `false`           | A pull request needs a passed verification on the latest commit.                          |
| `maxFeedbackCorrections` | `3`               | Correction Tasks from PR feedback per Work; beyond it the Work needs attention.           |
| `reminderAfterMs`        | 24 hours          | Delay before the first reminder of a pending approval.                                   |
| `budget`                 | `execution.budget` | `maxTokens`, `maxCostUsd`, `maxExecutions`, `maxMinutes` per Work.                     |
| `runtime`                | defaults          | Environment lifecycle (`per_execution`, `per_work`, `persistent`; idle timeout 30 minutes, max lifetime 24 hours), where the result is posted, Workspace retention. |
| `repositories`           | none              | Per repository (`owner/name`): another environment, and the autonomy of `publish` and `pr`. |

Default autonomy: `requirements: auto`, `plan: approve`, `execution: auto`, `publish: auto`, `pr: auto` (behind a
passed verification when required), `feedback: auto`, `merge: approve` (it can never be `auto`).

## Intake rules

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
(see the [API](api.md#which-team-runs-a-request) and [webhooks](webhooks-and-schedules.md)).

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

[Implemented design](../design/design-v2.md).
