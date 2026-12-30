# 0019 Agent registry: versioned entities, files as import/export, database as execution source

Status: accepted (design v3, section 9). Completed by [0030](0030-catalogo-agenti-unico.md).

As built: the tools an agent references must resolve, but the execution endpoint does not yet restrict the agent
to them (point 6).

## Context

`AgentStore` is a list shown in the console; `SharedAgentCatalog` adds immutable versions
(`shared_agent_versions`, a new version when the fingerprint changes). An `AgentDefinition` holds id,
name, version, `runtime` (`codex` or `claude`), an instructions reference, `capabilities` and free-text
`settings`; model and effort are strings in `settings`. Skills (playbooks) and tools are configured
elsewhere and belong to no agent. A factory with several agents and per-Task assignment needs a real
registry: things that can be referenced, versioned, retired and queried.

## Decision

1. **Three entity types**, each with immutable versions: **Agent**, **Skill/Playbook** and **Tool/MCP**.
   An Agent _references_ the Skills and Tools it uses (a specific version or "latest active"), it does not
   copy them. A Skill is reused by many Agents.
2. **Lifecycle.** A version is `draft`, `active` or `retired`. Only `active` versions are assignable;
   `retired` ones stay readable for Works that already used them. The default is the latest active version.
3. **Files.** Definitions can be exported and imported as files (for example YAML in a repository), so
   they are versioned in git and reviewed in a PR. The database remains the source for execution; import
   and export are not optional.
4. **Query.** An Agent declares a role (a free label), capabilities and runtime. The registry is queried by
   role or capability; the coordinator uses it to propose each Task's agent. There is no automatic
   matching on cost or load.
5. **Assignment.** The plan proposes the agent of each Task (covered by plan approval). The Profile limits
   which agents are assignable (ADR 0017). With none proposed, the Profile's coordinator is used.
6. **Tools and MCP.** An Agent declares which Overlord tools and external MCP servers it may use; the
   execution endpoint exposes only those. MCP servers are registered by the administrator, never by an
   agent. Secrets follow ADR 0004 and 0010: never in argv, Pod env or logs.
7. **Logins stay in Connections.** The registry holds no credentials; agents refer to Connections by
   type. Codex and Claude constraints (ADR 0009) are unchanged.
8. **One session per Task** with its own resume handle (ADR 0015).

## Consequences

- `AgentDefinition.settings` stops being a bag of strings for model and effort; they become fields.
- Skills and playbooks move into the registry; `ExecutionConfig.playbooks` goes away.
- Version pinning makes a Work reproducible: its Tasks record the exact versions used.
- Import and export need a file schema and validation (specified in design v3, section 9).
