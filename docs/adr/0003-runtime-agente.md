# 0003 Agent runtime as a port

**Context.** Several agents (Codex, Claude Code) are needed, with the same tools and constraints.
**Decision.** `AgentRuntime` (start/resume/cancel/validateHandle) is a port; the trusted context and
the MCP tools are shared in `agent-context.ts`. The runtime is chosen per agent (`runtime`).
Sessions are resumable through an opaque handle; if the handle is invalid, the run restarts by
rehydrating the inputs.
**Consequences.** Adding a runtime touches neither the scheduler nor the tools. Usage (tokens, cost)
is returned in the result and stored per execution.
