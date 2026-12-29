import { randomUUID } from "node:crypto";
import type { WorkRepository } from "@overlord/core/application";
import express from "express";
import { z } from "zod";
import {
  AUTONOMY_STEPS,
  EnvironmentError,
  type ApprovalEvent,
  type AutonomyStep,
} from "@overlord/core/domain";
import type { SqliteApprovalRepository } from "@overlord/core/adapters/sqlite-approvals";
import type { UnifiedWorkService } from "./unified-work.js";

const decisionRequest = z.strictObject({
  step: z.enum(AUTONOMY_STEPS),
  decision: z.enum(["approve", "reject"]),
  target: z.string().min(1).max(80).optional(),
  revision: z.number().int().min(0).optional(),
  note: z.string().max(4000).optional(),
});

/** What the agent is told when a step is decided; the next turn starts so it proceeds or revises. */
export function followUpText(step: AutonomyStep, granted: boolean, note?: string): string {
  const reason = note ? (granted ? " Note: " : " Reason: ") + note : "";
  if (granted) return `Step "${step}" approved. Proceed.` + reason;
  return `Step "${step}" rejected.` + reason + " Revise it and ask for approval again.";
}

/**
 * The single approval event over HTTP (ADR 0016): console, Linear and chat adapters all end up recording the
 * same `approval.granted` / `approval.rejected`. The first decision for a (Work, step, target, revision)
 * wins; a repeat answers with the decision in force and starts no new turn.
 */
export function stepDecisionsHttp(
  service: Pick<UnifiedWorkService, "followUp"> & {
    stores: { works: Pick<WorkRepository, "getWork"> };
  },
  approvals: Pick<SqliteApprovalRepository, "list" | "record">,
  actor: () => string = () => "owner",
) {
  const router = express.Router();
  router.get("/work/:id/decisions", (request, response) => {
    const id = String(request.params.id);
    if (!service.stores.works.getWork(id))
      throw new EnvironmentError("not_found", "Work not found");
    response.json({ decisions: approvals.list(id) });
  });
  router.post("/work/:id/decisions", async (request, response) => {
    const id = String(request.params.id);
    const parsed = decisionRequest.safeParse(request.body);
    if (!parsed.success) throw new EnvironmentError("policy_denied", "Invalid decision");
    const body = parsed.data;
    const work = service.stores.works.getWork(id);
    if (!work) throw new EnvironmentError("not_found", "Work not found");
    const event: ApprovalEvent = {
      type: body.decision === "approve" ? "approval.granted" : "approval.rejected",
      workId: id,
      step: body.step,
      ...(body.target !== undefined && { target: body.target }),
      ...(body.revision !== undefined && { revision: body.revision }),
      actor: actor(),
      ...(body.note !== undefined && { note: body.note }),
      at: new Date().toISOString(),
    };
    const result = approvals.record(event);
    // A feedback decision starts or skips its Task by itself: a turn of the coordinator would repeat it.
    if (result.recorded && body.step !== "feedback")
      await service.followUp(
        id,
        followUpText(body.step, event.type === "approval.granted", body.note),
        randomUUID(),
      );
    response.status(result.recorded ? 202 : 200).json({
      recorded: result.recorded,
      decision: result.event,
    });
  });
  const errors: express.ErrorRequestHandler = (error, _request, response, next) => {
    if (error instanceof EnvironmentError)
      response
        .status(error.code === "not_found" ? 404 : error.code === "conflict" ? 409 : 422)
        .json({ error: error.message });
    else next(error);
  };
  router.use(errors);
  return router;
}
