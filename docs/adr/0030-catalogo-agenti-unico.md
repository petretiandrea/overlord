# 0030 The registry is the only agent catalog

Status: accepted. Completes [0019](0019-registry-agenti.md) for agents.

## Context

There were three agent models. The console kept its own list (`AgentProfile`), versioned by a second component when
it changed, for Team coordinators; the registry held the specialists for single Tasks; the `AgentDefinition` snapshot
was built from either. So there were two catalogs and two ways to resolve instructions and skills.

## Decision

1. **The registry is the only source.** A Team's coordinator and its specialists are registry agents. The console has
   one Agents page; `/agents` is removed in favour of `/registry/agents`.
2. **`AgentDefinition` stays the pinned snapshot**, always of one registry version (`registry:<id>:<version>`), and
   instructions and skills are resolved from that version by one path.
3. **Saving from the console publishes**: the next version, already active. Importing a file still creates a draft.
4. **Disabled means no active version.** A Team cannot start Works with such a coordinator; saving it enabled again
   publishes a new version. The `default` agent cannot be disabled or deleted. An agent that no Profile, Work or Task
   names can be deleted with its versions.
5. **A "latest" skill that was retired is no longer given** to the agent; it does not fail the Task, so retiring a
   skill cannot stop the agents that list it. A pinned version still resolves after retirement. Activating an agent
   still requires every reference to resolve.
6. **Upgrade** (`execution.db` version 4): each console agent and each version a Work pinned becomes a registry
   version with the role `general`, and those Works are pointed at it. Version numbers are kept, because the
   environment of a Work is matched on them; only an id the registry already had is offset. `agent_profiles` and
   `shared_agent_versions` are left in place and no longer read.

## Consequences

- An agent may have empty instructions, and may carry runtime settings other than model and effort (`settings`).
- Specialists' instructions may be 20000 characters, like the console allowed (before: 12000).
- Scripts that called `/agents` have to call `/registry/agents`.
