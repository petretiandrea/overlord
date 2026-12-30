import type {
  Profile,
  PlanOperation,
  RegistryAgent,
  TaskAgentRef,
  Work,
} from "@overlord/core/domain";
import { agentAllowed, latestActive } from "@overlord/core/domain";

/**
 * Why a Task may not use this registry agent, or null when it may (ADR 0019): the version must exist and be
 * active (a draft is not ready, a retired one is no longer chosen) and the Work's Profile must allow it.
 */
export function agentRefProblem(
  ref: TaskAgentRef,
  registry: { get(kind: "agent", id: string, version: number): RegistryAgent | undefined },
  profile: Profile | undefined,
): string | null {
  const agent = registry.get("agent", ref.id, ref.version);
  if (!agent) return `Unknown agent ${ref.id} version ${ref.version}`;
  if (agent.state !== "active") return `Agent ${ref.id} version ${ref.version} is ${agent.state}`;
  if (!profile) return "This Work has no stored Profile that allows other agents";
  if (!agentAllowed(profile, agent.id, agent.role))
    return `Profile ${profile.id} does not allow agent ${agent.id}`;
  return null;
}

/** An agent a plan edit may assign to a Task, as the planner sees it. */
export type AssignableAgent = Pick<
  RegistryAgent,
  "id" | "version" | "name" | "role" | "runtime" | "model" | "effort"
>;

/** The newest active version of every registry agent the Profile allows. */
export function assignableAgents(
  registry: { list(kind: "agent"): RegistryAgent[] },
  profile: Profile | undefined,
): AssignableAgent[] {
  if (!profile) return [];
  const versions = registry.list("agent");
  return [...new Set(versions.map((agent) => agent.id))].flatMap((agentId) => {
    const agent = latestActive(versions, agentId);
    if (!agent || !agentAllowed(profile, agent.id, agent.role)) return [];
    const { id, version, name, role, runtime, model, effort } = agent;
    return [{ id, version, name, role, runtime, model, effort }];
  });
}

/** The first problem among the agents a plan edit assigns to Tasks, or null. */
export function planAgentProblem(
  operations: readonly PlanOperation[],
  work: Work,
  registry: Parameters<typeof agentRefProblem>[1],
  profileOf: (work: Work) => Profile | undefined,
): string | null {
  const profile = profileOf(work);
  for (const operation of operations) {
    if ((operation.op === "add_task" || operation.op === "set_agent") && operation.agentRef) {
      const problem = agentRefProblem(operation.agentRef, registry, profile);
      if (problem) return problem;
    }
  }
  return null;
}
