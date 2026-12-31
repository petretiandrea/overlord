import type { EnvironmentService, ExecutionScheduler } from "@overlord/core/application";
import { stepMode } from "@overlord/core/domain";
import { repositoryPolicy } from "../repository-policy.js";
import { updateRequirementAndFlag } from "../work/requirement-update.js";
import { liveProfilePolicies } from "../work/task-execution.js";
import type { PlanViewOptions } from "../http/work-plan.js";
import type { Storage } from "./storage.js";

/** What the owner is asked about a Work: the plan and requirements, with the modes and decisions in force. */
export function createPlanView(
  storage: Storage,
  resources: EnvironmentService,
  scheduler: () => ExecutionScheduler,
): PlanViewOptions {
  const { database, stores, plans, requirements, approvals, profiles } = storage;
  return {
    work: (id) => stores.works.getWork(id) ?? undefined,
    works: (page, statuses) => stores.works.pageWorks(page, statuses),
    plan: (workId) => plans.getPlan(workId),
    requirements: (workId) => requirements.list(workId),
    planMode: (entry) => stepMode("plan", liveProfilePolicies(profiles, entry)?.autonomy),
    planDecision: (workId, revision) => approvals.atRevision(workId, "plan", revision),
    requirementsMode: (entry) =>
      stepMode("requirements", liveProfilePolicies(profiles, entry)?.autonomy),
    requirementsDecision: (workId, revision) =>
      approvals.atRevision(workId, "requirements", revision),
    feedbackMode: (entry) => stepMode("feedback", liveProfilePolicies(profiles, entry)?.autonomy),
    feedbackDecision: (workId, taskId, revision) =>
      approvals.find(workId, "feedback", taskId, revision),
    publishMode: (entry) =>
      repositoryPolicy({ profiles, approvals }).publishMode(
        entry,
        (resources.workspace(entry.id)?.repositories ?? []).map((item) => item.fullName),
      ),
    publishDecision: (workId) => approvals.find(workId, "publish"),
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
