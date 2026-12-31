import { pageRequest, sendPage, workStatuses } from "./pagination.js";
import {
  boardEntry,
  requirementsRevision,
  type Page,
  type PageRequest,
  type StepGate,
} from "@overlord/core/application";
import express from "express";
import {
  EnvironmentError,
  type Requirement,
  type RequirementUpdate,
  type Work,
} from "@overlord/core/domain";

/**
 * Read side of a Work's plan for the console and the chat adapters (ADR 0016), plus what the routes need besides it.
 * Decisions themselves go through `POST /work/:id/decisions`.
 */
export interface PlanViewOptions {
  gate: Pick<StepGate, "describe">;
  work: (id: string) => Work | undefined;
  /** Every Work, for the Board; absent when the Board is not served. */
  works?: (page: PageRequest, statuses?: Work["status"][]) => Page<Work>;
  /** The owner's retry of a failed Task or one in conflict. */
  retryTask?: (workId: string, taskId: string) => void;
  /** The owner's change to a requirement (edit, waive, reopen, mark done); returns the Work's requirements. */
  updateRequirement?: (workId: string, id: string, update: RequirementUpdate) => Requirement[];
}

export function workPlanHttp(options: PlanViewOptions) {
  const router = express.Router();
  router.get("/board", (request, response) => {
    if (!options.works) throw new EnvironmentError("not_found", "The Board is not available");
    const page = options.works(pageRequest(request.query), workStatuses(request.query));
    sendPage(
      response,
      page,
      page.items.map((work) => boardEntry(work, options.gate.describe(work))),
    );
  });
  router.get("/work/:id/plan", (request, response) => {
    const work = options.work(String(request.params.id));
    if (!work) throw new EnvironmentError("not_found", "Work not found");
    response.json(options.gate.describe(work));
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
  return router;
}
