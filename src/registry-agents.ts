import type { AgentInstructions, AgentSkill } from "@overlord/core/application";
import {
  agentAllowed,
  ExecutionFailure,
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
const MAX_INSTRUCTIONS = 12000;

interface Registry {
  get(kind: "agent", id: string, version: number): RegistryAgent | undefined;
  list(kind: "skill" | "tool"): (RegistrySkill | RegistryTool)[];
}

/** The pinned reference a Task's agent travels under in the route: the registry id and version. */
const referenceOf = (agent: Pick<RegistryAgent, "id" | "version">) =>
  `${PREFIX}${encodeURIComponent(agent.id)}:${agent.version}`;

/** A registry agent as the definition the scheduler and the runtimes already understand. */
export function registryAgentDefinition(agent: RegistryAgent): AgentDefinition {
  const settings: Record<string, string> = {};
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

/** Instructions of registry agents (their text and skills); every other reference goes to the base. */
export class RegistryInstructions implements AgentInstructions {
  constructor(
    private readonly base: AgentInstructions,
    private readonly registry: Registry,
  ) {}
  /** The pinned registry agent of a Work with its references resolved, or undefined for any other agent. */
  private resolved(work: Work) {
    const reference = work.route.agent.instructionsRef;
    if (!reference.startsWith(PREFIX)) return undefined;
    const agent = this.registry.get("agent", work.route.agent.id, work.route.agent.version);
    if (!agent || referenceOf(agent) !== reference)
      throw new ExecutionFailure("policy_denied", "Pinned registry agent unavailable");
    return resolveAgent(
      agent,
      this.registry
        .list("skill")
        .filter((entity): entity is RegistrySkill => entity.kind === "skill"),
      this.registry.list("tool").filter((entity): entity is RegistryTool => entity.kind === "tool"),
    );
  }
  async load(work: Work, signal: AbortSignal): Promise<string> {
    if (!work.route.agent.instructionsRef.startsWith(PREFIX)) return this.base.load(work, signal);
    signal.throwIfAborted();
    // Resolving fails the Task when a referenced skill is a draft or missing; the skills themselves are not
    // pasted here (a skill is long and has files next to it): they reach the agent as on-demand skills.
    const { agent } = this.resolved(work)!;
    if (agent.instructions.length > MAX_INSTRUCTIONS)
      throw new ExecutionFailure("policy_denied", "Instructions exceed budget");
    return agent.instructions;
  }
  /** The skills assigned to the agent, as on-demand skills with the files next to them, then the base's. */
  async skills(work: Work, signal: AbortSignal): Promise<AgentSkill[]> {
    signal.throwIfAborted();
    const base = (await this.base.skills?.(work, signal)) ?? [];
    const resolved = this.resolved(work);
    const skills = resolved ? resolved.skills : this.newestActive(work.route.agent.skills ?? []);
    const assigned: AgentSkill[] = skills.map((skill) => ({
      id: skill.id,
      description: skill.description,
      body: skill.body,
      assigned: true,
      ...(skill.files?.length && { files: skill.files }),
    }));
    const taken = new Set(assigned.map((skill) => skill.id));
    return [...assigned, ...base.filter((skill) => !taken.has(skill.id))];
  }
  /** The newest active version of each id; one that is no longer active is left out. */
  private newestActive(ids: readonly string[]): RegistrySkill[] {
    if (!ids.length) return [];
    const newest = new Map<string, RegistrySkill>();
    for (const entity of this.registry.list("skill"))
      if (
        entity.kind === "skill" &&
        entity.state === "active" &&
        ids.includes(entity.id) &&
        (newest.get(entity.id)?.version ?? 0) < entity.version
      )
        newest.set(entity.id, entity);
    return ids.flatMap((id) => newest.get(id) ?? []);
  }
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
    match: skill.match!,
    description: skill.description,
    instructions: skill.body,
    ...(skill.files?.length && { files: skill.files }),
  }));
}
