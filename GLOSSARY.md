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

**Codex login lease**:
The exclusive right, held by one Codex execution at a time, to use and refresh the ChatGPT login.
_Avoid_: lock, mutex
