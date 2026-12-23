import express from "express";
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
export function workPlanHttp(options: {
  work: (id: string) => Work | undefined;
  plan: (workId: string) => TaskPlan;
  requirements: (workId: string) => readonly Requirement[];
  planMode: (work: Work) => AutonomyMode;
  planDecision: (workId: string, revision: number) => ApprovalEvent | undefined;
}) {
  const router = express.Router();
  router.get("/work/:id/plan", (request, response) => {
    const work = options.work(String(request.params.id));
    if (!work) throw new EnvironmentError("not_found", "Work not found");
    const plan = options.plan(work.id);
    const mode = options.planMode(work);
    const decision = options.planDecision(work.id, plan.revision);
    response.json({
      plan,
      requirements: options.requirements(work.id),
      mode,
      decision: decision ?? null,
      awaitingDecision: plan.tasks.length > 0 && decideStep(mode, decision).action === "wait",
    });
  });
  const errors: express.ErrorRequestHandler = (error, _request, response, next) => {
    if (error instanceof EnvironmentError)
      response.status(error.code === "not_found" ? 404 : 422).json({ error: error.message });
    else next(error);
  };
  router.use(errors);
  return router;
}
