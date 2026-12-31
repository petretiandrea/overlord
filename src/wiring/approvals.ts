import {
  StepGate,
  type EnvironmentService,
  type ExecutionScheduler,
} from "@overlord/core/application";
import { updateRequirementAndFlag } from "../work/requirement-update.js";
import type { WorkCommands } from "../work/commands.js";
import { liveProfilePolicies } from "../work/task-execution.js";
import type { PlanViewOptions } from "../http/work-plan.js";
import type { Storage } from "./storage.js";

/** The one step gate of the controller: what waits for the owner, and what a decision sets off. */
export function createStepGate(
  storage: Storage,
  resources: EnvironmentService,
  /** Built after the gate, so it is asked for at each use. */
  commands: () => WorkCommands,
): StepGate {
  const { plans, requirements, approvals, profiles } = storage;
  return new StepGate({
    plan: (workId) => plans.getPlan(workId),
    requirements: (workId) => requirements.list(workId),
    autonomy: (work, repository) => liveProfilePolicies(profiles, work, repository)?.autonomy,
    repositories: (workId) =>
      (resources.workspace(workId)?.repositories ?? []).map((item) => item.fullName),
    approvals,
    work: {
      followUp: (workId, prompt, key) => commands().followUp(workId, prompt, key),
      reopen: (workId) => commands().reopen(workId),
    },
  });
}

/** What the plan and Board routes read and change. */
export function createPlanView(
  storage: Storage,
  gate: StepGate,
  scheduler: () => ExecutionScheduler,
): PlanViewOptions {
  const { database, stores, plans, requirements } = storage;
  return {
    gate,
    work: (id) => stores.works.getWork(id) ?? undefined,
    works: (page, statuses) => stores.works.pageWorks(page, statuses),
    retryTask: (workId, taskId) => scheduler().retryTask(workId, taskId),
    updateRequirement: (workId, id, update) =>
      updateRequirementAndFlag(
        { uow: database, requirements, plans },
        workId,
        id,
        update,
        "owner",
        new Date().toISOString(),
      ),
  };
}
