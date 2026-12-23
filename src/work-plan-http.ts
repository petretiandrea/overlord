import express from "express";
import type { AwaitingStep } from "./approval-commands.js";
import { requirementsRevision } from "./task-execution.js";
import {
  decideStep,
  EnvironmentError,
  type ApprovalEvent,
  type AutonomyMode,
  type Requirement,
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
  /** Publishing (push, PR, GitHub credentials) is decided once per Work. */
  publishMode?: (work: Work) => AutonomyMode;
  publishDecision?: (workId: string) => ApprovalEvent | undefined;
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
  return {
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
    awaitingDecision: plan.tasks.length > 0 && decideStep(mode, decision).action === "wait",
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
  ];
}

export function workPlanHttp(options: PlanViewOptions) {
  const router = express.Router();
  router.get("/work/:id/plan", (request, response) => {
    const work = options.work(String(request.params.id));
    if (!work) throw new EnvironmentError("not_found", "Work not found");
    response.json(describePlan(options, work));
  });
  const errors: express.ErrorRequestHandler = (error, _request, response, next) => {
    if (error instanceof EnvironmentError)
      response.status(error.code === "not_found" ? 404 : 422).json({ error: error.message });
    else next(error);
  };
  router.use(errors);
  return router;
}
