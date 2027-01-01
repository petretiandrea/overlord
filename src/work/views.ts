import type { EnvironmentService } from "@overlord/core/application";
import {
  diagnoseRecovery,
  qualityReport,
  sumUsage,
  workSituation,
  type PlanView,
  type Work,
  type WorkDetail,
} from "@overlord/core/domain";
import type { UnifiedWorkStores } from "./service.js";

type ReadStores = Pick<UnifiedWorkStores, "works" | "sessions" | "executions" | "outbox">;

/** One row of the Work list: its title, how many executions it had and how many inputs wait. */
export function workListItem(stores: ReadStores, work: Work) {
  const inputs = stores.works.listInputs(work.id);
  const consumed = stores.sessions.getExecutionSession(work.id).consumedThrough;
  return {
    ...work,
    title:
      work.resource.title ??
      work.resource.display ??
      inputs[0]?.input.split("\n")[0].slice(0, 140) ??
      work.resource.id,
    executions: stores.executions.listExecutions(work.id).length,
    pendingInputs: inputs.filter((input) => input.sequence > consumed).length,
  };
}

/** Usage totals over every Work, per agent, and the breakdown of the given Works. */
export function usageReport(stores: ReadStores, works: readonly Work[]) {
  const agents = stores.executions.usageByAgent();
  return {
    total: agents.reduce(
      (sum, agent) => ({
        executions: sum.executions + agent.executions,
        inputTokens: sum.inputTokens + agent.inputTokens,
        cachedInputTokens: sum.cachedInputTokens + agent.cachedInputTokens,
        outputTokens: sum.outputTokens + agent.outputTokens,
        unpricedExecutions: sum.unpricedExecutions + agent.unpricedExecutions,
        costUsd: sum.costUsd + agent.costUsd,
        durationMs: sum.durationMs + agent.durationMs,
      }),
      sumUsage([]),
    ),
    agents,
    works: works.map((work) => ({
      id: work.id,
      title: work.resource.title ?? work.resource.display ?? work.resource.id,
      status: work.status,
      agent: work.route.agent.id,
      ...sumUsage(stores.executions.listExecutions(work.id)),
    })),
  };
}

/** Success, rework and cost per merged PR over every Work. */
export function qualityView(stores: ReadStores, planView: (work: Work) => PlanView) {
  const works = stores.works.listWorks();
  const byId = new Map(works.map((work) => [work.id, work]));
  return {
    rows: qualityReport({
      works,
      executions: stores.executions.listExecutionRecords(),
      inputs: (workId) => stores.works.listInputs(workId),
      tasks: (workId) => planView(byId.get(workId)!).plan.tasks,
    }),
  };
}

/** Everything the console shows about one Work, with its situation derived once. */
export function workDetail(
  stores: ReadStores,
  resources: EnvironmentService,
  planView: (work: Work) => PlanView,
  work: Work,
): WorkDetail {
  const inputs = stores.works.listInputs(work.id);
  const executions = stores.executions.listExecutions(work.id);
  const outbox = stores.outbox.listOutbox(work.id);
  const workspace = resources.workspace(work.id);
  return {
    work,
    inputs,
    session: stores.sessions.getExecutionSession(work.id),
    executions,
    outbox,
    workspace,
    environments: resources.list(work.id),
    recovery: diagnoseRecovery({ work, executions, outbox, workspace }),
    situation: workSituation({ work, inputs, executions, outbox, plan: planView(work) }),
  };
}
