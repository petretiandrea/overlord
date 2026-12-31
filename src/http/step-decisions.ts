import { randomUUID } from "node:crypto";
import type { StepGate, WorkRepository } from "@overlord/core/application";
import express from "express";
import { z } from "zod";
import { AUTONOMY_STEPS, EnvironmentError, type ApprovalEvent } from "@overlord/core/domain";

const decisionRequest = z.strictObject({
  step: z.enum(AUTONOMY_STEPS),
  decision: z.enum(["approve", "reject"]),
  target: z.string().min(1).max(80).optional(),
  revision: z.number().int().min(0).optional(),
  note: z.string().max(4000).optional(),
});

/**
 * The single approval event over HTTP (ADR 0016): console, Linear and chat adapters all end up recording the
 * same `approval.granted` / `approval.rejected`. The first decision for a (Work, step, target, revision)
 * wins; a repeat answers with the decision in force and starts no new turn.
 */
export function stepDecisionsHttp(
  gate: Pick<StepGate, "decisions" | "decide">,
  works: Pick<WorkRepository, "getWork">,
  actor: () => string = () => "owner",
) {
  const router = express.Router();
  router.get("/work/:id/decisions", (request, response) => {
    const id = String(request.params.id);
    if (!works.getWork(id)) throw new EnvironmentError("not_found", "Work not found");
    response.json({ decisions: gate.decisions(id) });
  });
  router.post("/work/:id/decisions", async (request, response) => {
    const id = String(request.params.id);
    const parsed = decisionRequest.safeParse(request.body);
    if (!parsed.success) throw new EnvironmentError("policy_denied", "Invalid decision");
    const body = parsed.data;
    const work = works.getWork(id);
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
    const result = await gate.decide(event, randomUUID());
    response.status(result.recorded ? 202 : 200).json({
      recorded: result.recorded,
      decision: result.event,
    });
  });
  return router;
}
