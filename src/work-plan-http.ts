import { isClosedWork } from "@overlord/core/domain";
import { pageRequest, sendPage, workStatuses } from "./pagination.js";
import type { Page, PageRequest } from "@overlord/core/application";
import express from "express";
import type { AwaitingStep } from "./approval-commands.js";
import { requirementsRevision } from "./task-execution.js";
import {
  decideStep,
  EnvironmentError,
  type ApprovalEvent,
  type AutonomyMode,
  RequirementError,
  type Requirement,
  type RequirementUpdate,
  type TaskPlan,
  type Work,
} from "@overlord/core/domain";

/**
 * Read side of a Work's plan for the console and the chat adapters: the Tasks, the requirements they serve and
 * whether the current plan revision still waits for the owner's decision (ADR 0016). Decisions themselves go
 * through `POST /work/:id/decisions`.
 */
export interface PlanViewOptions {
  work: (id: string) => Work | undefined;
  plan: (workId: string) => TaskPlan;
  requirements: (workId: string) => readonly Requirement[];
  planMode: (work: Work) => AutonomyMode;
  planDecision: (workId: string, revision: number) => ApprovalEvent | undefined;
  requirementsMode?: (work: Work) => AutonomyMode;
  requirementsDecision?: (workId: string, revision: number) => ApprovalEvent | undefined;
  /** Reacting to a pull request signal is decided per Task and round. */
  feedbackMode?: (work: Work) => AutonomyMode;
  feedbackDecision?: (
    workId: string,
    taskId: string,
    revision: number,
  ) => ApprovalEvent | undefined;
  /** Publishing (push, PR, GitHub credentials) is decided once per Work. */
  publishMode?: (work: Work) => AutonomyMode;
  publishDecision?: (workId: string) => ApprovalEvent | undefined;
  /** Every Work, for the Board; absent when the Board is not served. */
  works?: (page: PageRequest, statuses?: Work["status"][]) => Page<Work>;
  /** The owner's change to a requirement (edit, waive, reopen, mark done); returns the Work's requirements. */
  /** The owner's retry of a failed Task or one in conflict. */
  retryTask?: (workId: string, taskId: string) => void;
  updateRequirement?: (workId: string, id: string, update: RequirementUpdate) => Requirement[];
}

/** What the owner is asked about a Work right now: its plan, its requirements and which of them wait. */
export function describePlan(options: PlanViewOptions, work: Work) {
  const plan = options.plan(work.id);
  const mode = options.planMode(work);
  const decision = options.planDecision(work.id, plan.revision);
  const requirements = options.requirements(work.id);
  const revision = requirementsRevision(requirements);
  const requirementsDecision = options.requirementsDecision?.(work.id, revision);
  const publishDecision = options.publishDecision?.(work.id);
  const awaitingFeedback = plan.tasks.flatMap((task) =>
    task.signal &&
    (task.status === "pending" || task.status === "ready") &&
    options.feedbackMode &&
    decideStep(
      options.feedbackMode(work),
      options.feedbackDecision?.(work.id, task.id, task.signal.revision),
    ).action === "wait"
      ? [{ taskId: task.id, title: task.title, revision: task.signal.revision }]
      : [],
  );
  return {
    awaitingFeedback,
    plan,
    requirements,
    requirementsRevision: revision,
    requirementsDecision: requirementsDecision ?? null,
    awaitingRequirements:
      !!options.requirementsMode &&
      requirements.length > 0 &&
      decideStep(options.requirementsMode(work), requirementsDecision).action === "wait",
    mode,
    decision: decision ?? null,
    publishDecision: publishDecision ?? null,
    awaitingPublish:
      !!options.publishMode &&
      decideStep(options.publishMode(work), publishDecision).action === "wait",
    // Signal Tasks are gated by `feedback`, not by the plan.
    awaitingDecision:
      plan.tasks.some((task) => !task.signal) && decideStep(mode, decision).action === "wait",
  };
}

/** The steps that wait for a decision, requirements first. */
export function awaitingSteps(options: PlanViewOptions, work: Work): AwaitingStep[] {
  const view = describePlan(options, work);
  return [
    ...(view.awaitingRequirements
      ? [{ step: "requirements" as const, revision: view.requirementsRevision }]
      : []),
    ...(view.awaitingDecision ? [{ step: "plan" as const, revision: view.plan.revision }] : []),
    ...(view.awaitingPublish ? [{ step: "publish" as const }] : []),
    ...view.awaitingFeedback.map(({ taskId, revision }) => ({
      step: "feedback" as const,
      target: taskId,
      revision,
    })),
  ];
}

export type BoardStage = "requirements" | "plan" | "running" | "pull_request" | "done";

/**
 * The Board column a Work belongs to: no plan yet means its requirements are being written, a plan nobody
 * started (or one waiting for the owner) is "plan", started Tasks mean "running", and once every Task is done
 * and a pull request is open the Work waits for its review.
 */
export function boardStage(
  work: Work,
  view: { plan: TaskPlan; awaitingDecision: boolean },
): BoardStage {
  if (isClosedWork(work)) return "done";
  const tasks = view.plan.tasks;
  if (!tasks.length) return "requirements";
  if (view.awaitingDecision) return "plan";
  if (!tasks.some((task) => ["running", "done", "failed", "conflict"].includes(task.status)))
    return "plan";
  const finished = tasks.every((task) => task.status === "done" || task.status === "skipped");
  return finished && (work.pullRequests?.length ?? 0) > 0 ? "pull_request" : "running";
}

/** One Work as the Board shows it: its column, what waits for the owner and how far its Tasks got. */
export function boardEntry(options: PlanViewOptions, work: Work) {
  const view = describePlan(options, work);
  const tasks = view.plan.tasks;
  return {
    workId: work.id,
    stage: boardStage(work, view),
    awaiting: awaitingSteps(options, work).map((entry) => entry.step),
    progress: {
      total: tasks.length,
      done: tasks.filter((task) => task.status === "done" || task.status === "skipped").length,
      failed: tasks.filter((task) => task.status === "failed" || task.status === "conflict").length,
    },
    pullRequests: work.pullRequests ?? [],
  };
}

export function workPlanHttp(options: PlanViewOptions) {
  const router = express.Router();
  router.get("/board", (request, response) => {
    if (!options.works) throw new EnvironmentError("not_found", "The Board is not available");
    const page = options.works(pageRequest(request.query), workStatuses(request.query));
    sendPage(
      response,
      page,
      page.items.map((work) => boardEntry(options, work)),
    );
  });
  router.get("/work/:id/plan", (request, response) => {
    const work = options.work(String(request.params.id));
    if (!work) throw new EnvironmentError("not_found", "Work not found");
    response.json(describePlan(options, work));
  });
  router.patch("/work/:id/requirements/:requirementId", (request, response) => {
    const work = options.work(String(request.params.id));
    if (!work) throw new EnvironmentError("not_found", "Work not found");
    if (!options.updateRequirement)
      throw new EnvironmentError("not_found", "Requirements are not available");
    const body = request.body as Record<string, unknown> | undefined;
    const keys = Object.keys(body ?? {});
    if (
      !body ||
      !keys.length ||
      keys.some((key) => !["text", "status", "evidence"].includes(key)) ||
      (body.text !== undefined && typeof body.text !== "string") ||
      (body.evidence !== undefined && typeof body.evidence !== "string") ||
      (body.status !== undefined && !["open", "done", "waived"].includes(String(body.status)))
    )
      throw new EnvironmentError("policy_denied", "Invalid requirement update");
    const requirements = options.updateRequirement(work.id, String(request.params.requirementId), {
      ...(body.text !== undefined && { text: body.text as string }),
      ...(body.status !== undefined && { status: body.status as RequirementUpdate["status"] }),
      ...(body.evidence !== undefined && { evidence: body.evidence as string }),
    });
    response.json({ requirements, requirementsRevision: requirementsRevision(requirements) });
  });
  router.post("/work/:id/tasks/:taskId/retry", (request, response) => {
    const work = options.work(String(request.params.id));
    if (!work) throw new EnvironmentError("not_found", "Work not found");
    if (!options.retryTask) throw new EnvironmentError("not_found", "Tasks are not available");
    options.retryTask(work.id, String(request.params.taskId));
    response.status(202).json({ retried: String(request.params.taskId) });
  });
  const errors: express.ErrorRequestHandler = (error, _request, response, next) => {
    if (error instanceof RequirementError)
      response
        .status(error.code === "unknown_requirement" ? 404 : 422)
        .json({ error: error.message });
    else if (error instanceof EnvironmentError)
      response
        .status(error.code === "not_found" ? 404 : error.code === "conflict" ? 409 : 422)
        .json({ error: error.message });
    else next(error);
  };
  router.use(errors);
  return router;
}
