# Concepts

These are the words Overlord uses everywhere, in the console, the API and this manual. The full, canonical list is the
[glossary](../../GLOSSARY.md).

```mermaid
erDiagram
  INTAKE_RULE }o--|| TEAM : "applies"
  TEAM ||--o{ WORK : "runs"
  TEAM }o--o{ AGENT : "allows, names a coordinator"
  WORK ||--|| WORKSPACE : "keeps files in"
  WORK ||--o{ REQUIREMENT : "is accepted by"
  WORK ||--o{ TASK : "is planned as"
  TASK }o--|| AGENT : "is done by"
  TASK ||--o{ EXECUTION : "is attempted by"
  EXECUTION }o--|| ENVIRONMENT : "runs in"
  ENVIRONMENT }o--|| EXECUTION_BACKEND : "is hosted by"
  AGENT }o--|| AGENT_RUNTIME : "uses the engine"
```

## The request

- **TriggerEvent**: Anything that asks Overlord to act, in one normalised form: a Linear issue assigned to the bot, a mention in a
project comment, a Slack mention, a signed webhook, a schedule firing, a comment or failing check on a pull request,
or a start from the console.
- **Intake rule**: Says when a TriggerEvent starts a Work and which Team runs it. It matches on the integration, the project, the
team and attributes such as `trigger`, with a priority to break ties. A request no rule matches starts nothing and
waits in the console to be reprocessed.
- **Team** (Profile in the API): How a Work is run: the coordinator agent, the agents a Task may use, the default environment, the autonomy of each
step, the budget and how many Tasks may run at once. See [Teams and intake](teams-and-intake.md).

## The work

- **Work**: The stable unit of work tied to one external resource: an issue, a chat thread, a project comment thread or a
manual start. Every later message on that resource continues the same Work, with the same files and context.
- **Requirement**: An acceptance criterion of the Work, drafted by the agent and approved (or edited, or waived) by the owner.
- **Task**: A session-sized piece of the Work with its own agent, branch, worktree and conversation. Tasks may depend on each
other; independent ones run in parallel. A Work with no plan has one implicit Task.
- **Execution**: One attempt at a Task, or at a turn of the Work. It can fail and be retried; the Work's files survive it.
- **Situation**: What is going on with a Work right now: its Board stage, who moves next, and what waits for the owner.
- **Owner question**: What the agent asks the owner at the end of a turn when only they can decide; the Work waits for the reply.

## Who does it

- **Agent**: A versioned registry entry: engine, model, instructions, skills and tools. Teams name one as coordinator.
- **Agent runtime** (engine): The program that reasons and edits code: Codex or Claude Code, each with its own **Agent login** (the ChatGPT
login for Codex, an OAuth token for Claude). See [Agents](agents.md).
- **Runtime session**: The engine's own conversation, resumed natively in the next execution of the same Work or Task.

## Where it runs

- **Execution backend**: The system that hosts environments: local Docker (Compose with Docker in Docker), Docker over SSH, or native
Kubernetes Pods. The controller decides from what a backend declares it can do, never from its name.
- **Environment**: A definition an agent runs in: backend, network mode, capabilities and a **Blueprint**, the recipe for its image
(base image, installation, setup and verification commands). See [Environments](environments.md).
- **Agent image**: The image published with every Overlord release with the tools agents use, and its **toolchain variants**
(`-go`, `-python`, `-go-python`).
- **Workspace**: The file space of a Work, holding its repository checkouts. It outlives environments: compute can be stopped and
recreated, the files stay.
- **Isolated / outbound network**: `isolated` has no network at all; `egress` reaches the internet and the controller's execution endpoint.
- **Readiness check**: One check of what an agent needs in order to start, with its outcome and a remedy.

## How the agent talks back

- **Execution endpoint**: The controller surface an agent calls during an execution: Overlord's tools, Linear, short-lived GitHub
credentials. It is a separate port, never exposed publicly.
- **Execution token**: The credential of a single execution for the execution endpoint, valid only while that execution is active.
- **Provider**: One external service (Linear, GitHub, Slack) or a built-in source (webhooks, schedules): how its events come in and
how replies go out.
