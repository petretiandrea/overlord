import type { ApprovalRequest } from "@overlord/provider";
import type { StepGate } from "@overlord/core/application";
import type { Work } from "@overlord/core/domain";

/**
 * Records an approval written in a chat or tracker (ADR 0016), so every adapter ends in the same event the console
 * records. Only people the Work's Profile lists as approvers may decide; a missing actor never may. The answer says
 * what happened, to be shown back where the command was written.
 */
export function approvalCommandHandler(deps: {
  findWork: (integrationId: string, resource: ApprovalRequest["resource"]) => Work | undefined;
  approvers: (work: Work) => readonly string[];
  gate: Pick<StepGate, "awaiting" | "decide">;
  now?: () => Date;
}) {
  return async (request: ApprovalRequest): Promise<{ message: string }> => {
    const work = deps.findWork(request.integrationId, request.resource);
    if (!work) return { message: "No Work of Overlord is attached to this item." };
    if (!request.actorId || !deps.approvers(work).includes(request.actorId))
      return {
        message:
          "You are not listed as an approver for this Work. Ask the owner to add you to the Profile's approvers, or decide in the Overlord console.",
      };
    const waiting = deps.gate.awaiting(work);
    const target = request.command.step
      ? waiting.find((entry) => entry.step === request.command.step)
      : waiting[0];
    if (!target)
      return {
        message: request.command.step
          ? `The ${request.command.step} step is not waiting for a decision.`
          : "Nothing waits for a decision on this Work.",
      };
    const granted = request.command.decision === "approve";
    const result = await deps.gate.decide(
      {
        type: granted ? "approval.granted" : "approval.rejected",
        workId: work.id,
        step: target.step,
        ...(target.target !== undefined && { target: target.target }),
        ...(target.revision !== undefined && { revision: target.revision }),
        actor: request.actorId,
        ...(request.command.note && { note: request.command.note }),
        at: (deps.now?.() ?? new Date()).toISOString(),
      },
      `approval:${work.id}:${target.step}:${target.revision ?? ""}:${request.command.decision}`,
    );
    if (!result.recorded) return { message: `The ${target.step} was already decided.` };
    return { message: `${granted ? "Approved" : "Rejected"} the ${target.step}.` };
  };
}
