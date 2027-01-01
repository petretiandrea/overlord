import type { AgentInstructions, AgentSkill } from "@overlord/core/application";
import {
  agentAllowed,
  ExecutionFailure,
  latestActive,
  RegistryError,
  resolveAgent,
  type AgentDefinition,
  type Playbook,
  type Profile,
  type RegistryAgent,
  type RegistrySkill,
  type RegistryTool,
  type Task,
  type Work,
} from "@overlord/core/domain";

const PREFIX = "registry:";
const MAX_INSTRUCTIONS = 20000;

interface Registry {
  get(kind: "agent", id: string, version: number): RegistryAgent | undefined;
  list(kind: "skill" | "tool"): (RegistrySkill | RegistryTool)[];
}

/** The pinned reference a Task's agent travels under in the route: the registry id and version. */
const referenceOf = (agent: Pick<RegistryAgent, "id" | "version">) =>
  `${PREFIX}${encodeURIComponent(agent.id)}:${agent.version}`;

/** A registry agent as the definition the scheduler and the runtimes already understand. */
export function registryAgentDefinition(agent: RegistryAgent): AgentDefinition {
  const settings: Record<string, string> = { ...agent.settings };
  if (agent.model) settings.model = agent.model;
  if (agent.effort) settings.effort = agent.effort;
  return {
    id: agent.id,
    name: agent.name,
    version: agent.version,
    runtime: agent.runtime,
    instructionsRef: referenceOf(agent),
    capabilities: agent.capabilities,
    ...(Object.keys(settings).length && { settings }),
  };
}

/**
 * The agent a Task runs with (ADR 0019), or undefined when the Task has none and the Work's agent applies. A draft
 * or missing version, or one the Work's Profile no longer allows, fails the Task instead of running another agent.
 * A retired version still runs, so a Task planned before the retirement can finish.
 */
export function taskAgent(
  registry: Pick<Registry, "get">,
  profileOf: (work: Work) => Profile | undefined,
) {
  return (work: Work, task: Task): AgentDefinition | undefined => {
    if (!task.agentRef) return undefined;
    const agent = registry.get("agent", task.agentRef.id, task.agentRef.version);
    const profile = profileOf(work);
    if (
      !agent ||
      agent.state === "draft" ||
      !profile ||
      !agentAllowed(profile, agent.id, agent.role)
    )
      throw new ExecutionFailure(
        "policy_denied",
        `Task agent ${task.agentRef.id} version ${task.agentRef.version} cannot be used by this Work`,
      );
    return registryAgentDefinition(agent);
  };
}

/**
 * The one way instructions and skills of an agent are resolved (ADR 0030): from the registry version the Work
 * or Task pinned. A reference that is not one fails the Task.
 */
export class RegistryInstructions implements AgentInstructions {
  constructor(private readonly registry: Registry) {}
  /** The pinned agent with its references resolved. */
  private resolved(work: Work) {
    const reference = work.route.agent.instructionsRef;
    const agent = this.registry.get("agent", work.route.agent.id, work.route.agent.version);
    if (!agent || referenceOf(agent) !== reference)
      throw new ExecutionFailure("policy_denied", "Pinned registry agent unavailable");
    const skills = this.registry
      .list("skill")
      .filter((entity): entity is RegistrySkill => entity.kind === "skill");
    try {
      return resolveAgent(
        // A "latest" skill that was retired since is no longer given; a pinned version must still resolve.
        {
          ...agent,
          skills: agent.skills.filter(
            (ref) => ref.version !== "latest" || latestActive(skills, ref.id),
          ),
        },
        skills,
        this.registry
          .list("tool")
          .filter((entity): entity is RegistryTool => entity.kind === "tool"),
      );
    } catch (error) {
      // A definition that cannot be used stays unusable: fail the Task with the reason, without retries.
      if (error instanceof RegistryError)
        throw new ExecutionFailure("unsupported_capability", error.message);
      throw error;
    }
  }
  async load(work: Work, signal: AbortSignal): Promise<string> {
    signal.throwIfAborted();
    // Resolving fails the Task when a referenced skill or tool cannot be used; the skills themselves are not
    // pasted here (a skill is long and has files next to it): they reach the agent as on-demand skills.
    const { agent } = this.resolved(work);
    if (agent.instructions.length > MAX_INSTRUCTIONS)
      throw new ExecutionFailure("policy_denied", "Instructions exceed budget");
    return agent.instructions;
  }
  /** The skills assigned to the agent, as on-demand skills with the files next to them. */
  async skills(work: Work, signal: AbortSignal): Promise<AgentSkill[]> {
    signal.throwIfAborted();
    return this.resolved(work).skills.map((skill) => ({
      id: skill.id,
      version: skill.version,
      description: skill.description,
      body: skill.body,
      assigned: true,
      ...(skill.files?.length && { files: skill.files }),
    }));
  }
}

/**
 * The agents a Profile can name, one per id: the newest active version, or, for a disabled agent, the newest
 * retired one marked as disabled. An agent that only has drafts is not one yet.
 */
export function registryAgentDefinitions(registry: {
  list(kind: "agent"): RegistryAgent[];
}): AgentDefinition[] {
  const versions = registry.list("agent");
  return [...new Set(versions.map((agent) => agent.id))].flatMap((id) => {
    const active = latestActive(versions, id);
    const agent =
      active ?? versions.filter((entry) => entry.id === id && entry.state === "retired").at(-1);
    return agent ? [{ ...registryAgentDefinition(agent), enabled: !!active }] : [];
  });
}

/**
 * The playbooks of the registry (ADR 0019, 0020): the newest active version of every skill that has a `match`.
 * They are offered on demand to every agent, whichever agent the Work runs with.
 */
export function registryPlaybooks(registry: Pick<Registry, "list">): Playbook[] {
  const latest = new Map<string, RegistrySkill>();
  for (const entity of registry.list("skill")) {
    if (entity.kind !== "skill" || entity.state !== "active" || !entity.match) continue;
    const current = latest.get(entity.id);
    if (!current || entity.version > current.version) latest.set(entity.id, entity);
  }
  return [...latest.values()].map((skill) => ({
    id: skill.id,
    version: skill.version,
    match: skill.match!,
    description: skill.description,
    instructions: skill.body,
    ...(skill.files?.length && { files: skill.files }),
  }));
}
