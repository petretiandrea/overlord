# Overlord

Personal software factory: receives work from trackers and chat and has agents carry it out in isolated environments.

## Execution

**Execution backend**:
The system that hosts the environments of Works (local Docker, Docker over SSH, Kubernetes), identified by a key.
_Avoid_: runtime, worker

**Backend capability**:
What a backend declares it can do; the controller decides based on it, never on the backend's key.

**Blueprint**:
The recipe from which an environment's image is obtained: base image, installation, setup, verification.
_Avoid_: Dockerfile

**Agent image**:
The official image published with every Overlord release, with the tools agents use; the default base of every environment.
_Avoid_: bundled image, base image

**Toolchain variant**:
An agent image with a fixed combination of pre-installed toolchains, chosen by toolchain detection instead of installing the toolchain in the environment.
_Avoid_: preset (those are the installation steps, not the image)

**Workspace↔backend pairing**:
The workspace provider a backend uses, fixed when the backend is registered.

**Execution endpoint**:
The controller surface an agent calls during an execution (tools, Linear, GitHub credentials), authorized by the execution token.
_Avoid_: tools URL, tools API

**Execution token**:
The credential the controller issues to a single execution to use the execution endpoint; valid while the execution is active.
_Avoid_: Work token, repository tools token

**Active execution**:
An execution still allowed to act: it is running, nobody has asked to cancel it, its lease has not expired and its Work is in progress.
_Avoid_: live execution, valid execution

**Isolated network** (`isolated`):
An environment with no network at all: no internet, no controller, no DNS. No agent can use it, because every agent requests `egress`.
_Avoid_: controller-only network

**Outbound network** (`egress`):
An environment with access to the internet and to the controller's execution endpoint; the installation's internal network can stay excluded.
_Avoid_: open network, bridge

**Readiness check**:
A single check of what an agent needs in order to start, with its outcome and remedy.
_Avoid_: spawn check, preflight check

## Credentials

**Agent login**:
The credential an agent uses to authenticate with its own vendor: ChatGPT login for Codex, OAuth token for Claude. Exactly one per agent.
_Avoid_: API key, access token

**Agent runtime** (engine in the console):
The program that reasons and carries out a Task (Codex, Claude Code), registered with a descriptor of what it accepts and how it logs in.
_Avoid_: runtime alone when a backend is meant, provider

**Codex login lease**:
The exclusive right, held by one Codex execution at a time, to use and refresh the ChatGPT login.
_Avoid_: lock, mutex

## Work

**Agent**:
A versioned definition in the registry of who does a Task: engine, instructions, skills and tools. A Team names one as coordinator and may allow others for single Tasks.
_Avoid_: agent profile, shared agent

**Work**:
The stable unit of work tied to one external resource (an issue, a chat thread or a project comment thread, or a manual start); it keeps its files and context across turns.
_Avoid_: job, task

**TriggerEvent**:
The normalised form of anything that asks Overlord to act: a tracker webhook, a chat mention, a console start, a schedule, a PR follow-up.
_Avoid_: webhook, message

**Task**:
A session-sized unit of a Work with its own dependencies, branch, agent and session; a Work with no plan has one implicit Task.
_Avoid_: job, step (a step is a free checklist line inside a Task)

**Requirement**:
An acceptance criterion of a Work, drafted by an agent and approved by the owner, with a simple status (open, done, waived).
_Avoid_: ticket, story

**Profile**:
A named, reusable set of working policies for a Work: autonomy per step, budget, allowed agents, default coordinator and default environment.
_Avoid_: binding, preset

**Intake rule**:
The routing rule that says when a TriggerEvent starts a Work (integration, project, team, attributes, priority) and which Profile applies.
_Avoid_: binding, route

**Agent Session**:
A conversation on the tracker side that continues the same Work; a new one reopens a completed or cancelled Work.
_Avoid_: run

**Situation**:
What is going on with a Work right now: its Board stage, who moves next and what waits for the owner. Derived in one place from the Work's records; clients only render it.
_Avoid_: work state, progress

**Human correction**:
A person stepping in on a pull request while it is open: a push, a review or comment that is not an approval, or a further input on the Work.
_Avoid_: rework (that also counts automatic corrections)

**Owner question**:
What the agent asks the owner of a Work at the end of a turn, when only they can decide or provide something; the Work waits for the reply, and the next input answers it.
_Avoid_: suspension, interrupt

**Runtime session**:
The agent runtime's own conversation for one Overlord session (a Work's or a Task's), resumed natively in later executions; it is kept on the Workspace, so any environment of the Work can continue it.
_Avoid_: agent session (that is the tracker's conversation), checkpoint

**Workspace**:
The file space of a Work, holding zero or more repository checkouts, distinct from the temporary environment that runs the agent.
_Avoid_: sandbox, checkout (a checkout is one repository inside it)
