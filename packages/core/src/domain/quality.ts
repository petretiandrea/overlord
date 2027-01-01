/**
 * Is the factory improving? Success, rework and cost per merged PR, one row per agent version, model and skill
 * set, so a change to any of them shows up as a new row to compare. Pure: computed from the stored records.
 */
import type { ExecutionAgent, ScheduledExecution } from "./execution-policy.js";
import type { Work, WorkInput, WorkPullRequest } from "./orchestration.js";
import type { Task } from "./tasks.js";

export interface QualityRow {
  agent: string;
  version: number;
  /** Null means the runtime's default model. */
  model: string | null;
  /** `id@version`, sorted. */
  skills: string[];

  // Executions this agent ran, whoever led the Work.
  executions: number;
  /** Tasks it ran; in a Work with no plan, each turn is one. */
  tasks: number;
  attemptsPerTask: number | null;
  /** Share of finished executions that failed, timed out or whose merged result failed verification. */
  failureRate: number | null;
  /** Share of finished executions of planned Tasks that ended in a merge conflict. */
  conflictRate: number | null;

  // PRs of the Works this agent led.
  pullRequests: number;
  merged: number;
  closedUnmerged: number;
  mergedWithoutCorrection: number;
  /** Per Work with a PR: correction Tasks plus the inputs people sent while a PR was open. */
  correctionRounds: number | null;
  /** Of Works whose PRs are all closed or merged. */
  costUsd: number;
  /** Null until something merged, or when the runtime reports no cost. */
  costPerMergedPr: number | null;
}

export interface QualitySource {
  works: readonly Work[];
  /** In the order they were created. */
  executions: readonly ScheduledExecution[];
  inputs(workId: string): readonly WorkInput[];
  tasks(workId: string): readonly Task[];
}

interface Group {
  row: Pick<QualityRow, "agent" | "version" | "model" | "skills">;
  executions: number;
  units: Map<string, number>;
  finished: number;
  failed: number;
  taskFinished: number;
  conflicts: number;
  pullRequests: number;
  merged: number;
  closedUnmerged: number;
  mergedWithoutCorrection: number;
  works: number;
  rounds: number;
  costUsd: number;
  settledMerged: number;
}

const ratio = (part: number, whole: number) => (whole ? part / whole : null);

export function qualityReport(source: QualitySource): QualityRow[] {
  const groups = new Map<string, Group>();
  const groupOf = (agent: Omit<ExecutionAgent, "instructionsHash" | "runtime">) => {
    const skills = agent.skills
      .map(({ id, version }) => (version === undefined ? id : `${id}@${version}`))
      .sort();
    const row = { agent: agent.id, version: agent.version, model: agent.model ?? null, skills };
    const key = JSON.stringify(row);
    let group = groups.get(key);
    if (!group) {
      group = {
        row,
        executions: 0,
        units: new Map(),
        finished: 0,
        failed: 0,
        taskFinished: 0,
        conflicts: 0,
        pullRequests: 0,
        merged: 0,
        closedUnmerged: 0,
        mergedWithoutCorrection: 0,
        works: 0,
        rounds: 0,
        costUsd: 0,
        settledMerged: 0,
      };
      groups.set(key, group);
    }
    return group;
  };

  const byWork = new Map<string, ScheduledExecution[]>();
  for (const execution of source.executions)
    byWork.set(execution.workId, [...(byWork.get(execution.workId) ?? []), execution]);

  for (const work of source.works) {
    const executions = byWork.get(work.id) ?? [];
    for (const execution of executions) {
      // One that never reached its runtime says nothing about an agent.
      if (!execution.agent) continue;
      const group = groupOf(execution.agent);
      group.executions += 1;
      // A canceled or unfinished run is neither a success nor a failure.
      if (!["succeeded", "failed", "timed_out"].includes(execution.status)) continue;
      const unit = `${work.id}:${execution.taskId ?? "turn-" + execution.inputWatermark}`;
      group.units.set(unit, (group.units.get(unit) ?? 0) + 1);
      group.finished += 1;
      if (execution.status !== "succeeded" || execution.taskOutcome === "failed") group.failed += 1;
      if (execution.taskId) {
        group.taskFinished += 1;
        if (execution.taskOutcome === "conflict") group.conflicts += 1;
      }
    }

    const tracked = (work.pullRequests ?? []).filter(
      (pr): pr is WorkPullRequest & { openedAt: string } => !!pr.openedAt,
    );
    if (!tracked.length) continue;
    // The latest run of the Work's own agent says which model and skills led it.
    const lead = [...executions]
      .reverse()
      .find((entry) => entry.agent?.id === work.route.agent.id)?.agent;
    const { id, version, settings } = work.route.agent;
    const group = groupOf(lead ?? { id, version, model: settings?.model, skills: [] });
    const inputs = source.inputs(work.id);
    const steered = (pr: { openedAt: string; outcome?: { at: string } }) =>
      inputs.filter(
        (input) =>
          input.receivedAt > pr.openedAt && (!pr.outcome || input.receivedAt <= pr.outcome.at),
      );
    group.works += 1;
    group.rounds +=
      source.tasks(work.id).reduce((sum, task) => sum + (task.corrections ?? 0), 0) +
      new Set(tracked.flatMap((pr) => steered(pr).map((input) => input.id))).size;
    for (const pr of tracked) {
      group.pullRequests += 1;
      if (pr.outcome?.state === "closed") group.closedUnmerged += 1;
      if (pr.outcome?.state !== "merged") continue;
      group.merged += 1;
      if (!pr.humanCorrection && !steered(pr).length) group.mergedWithoutCorrection += 1;
    }
    // Only once nothing is open is the money spent on a Work final.
    if (tracked.every((pr) => pr.outcome)) {
      group.costUsd += executions.reduce((sum, entry) => sum + (entry.usage?.costUsd ?? 0), 0);
      group.settledMerged += tracked.filter((pr) => pr.outcome?.state === "merged").length;
    }
  }

  return [...groups.values()].map((group) => ({
    ...group.row,
    executions: group.executions,
    tasks: group.units.size,
    attemptsPerTask: ratio(group.finished, group.units.size),
    failureRate: ratio(group.failed, group.finished),
    conflictRate: ratio(group.conflicts, group.taskFinished),
    pullRequests: group.pullRequests,
    merged: group.merged,
    closedUnmerged: group.closedUnmerged,
    mergedWithoutCorrection: group.mergedWithoutCorrection,
    correctionRounds: ratio(group.rounds, group.works),
    costUsd: group.costUsd,
    costPerMergedPr: group.costUsd ? ratio(group.costUsd, group.settledMerged) : null,
  }));
}
