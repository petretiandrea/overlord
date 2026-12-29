import type { ApprovalEvent, Work } from "@overlord/core/domain";
import { followUpText } from "./step-decisions.js";

export interface ApprovalCommand {
  decision: "approve" | "reject";
  step?: AwaitingStep["step"];
  note?: string;
}

/** `/approve`, `/reject`, optionally a step, then an optional note. Anything else is not a command. */
export function parseApprovalCommand(text: string): ApprovalCommand | null {
  const match =
    /^\s*\/(approve|reject)(?:\s+(plan|requirements|publish|feedback)\b)?(?:\s+([\s\S]*))?$/i.exec(
      text,
    );
  if (!match) return null;
  const note = match[3]?.trim();
  return {
    decision: match[1].toLowerCase() as ApprovalCommand["decision"],
    ...(match[2] && { step: match[2].toLowerCase() as AwaitingStep["step"] }),
    ...(note && { note: note.slice(0, 4000) }),
  };
}

export interface AwaitingStep {
  step: "plan" | "requirements" | "publish" | "feedback";
  /** The Task a `feedback` decision is about. */
  target?: string;
  /** Absent for a step decided once per Work, like publishing. */
  revision?: number;
}

export interface ApprovalRequest {
  integrationId: string;
  resource: { provider: string; type: string; id: string };
  /** The person who wrote the command, as the provider names them; absent when the provider did not say. */
  actorId?: string;
  command: ApprovalCommand;
}

/**
 * Records an approval written in a chat or tracker (ADR 0016), so every adapter ends in the same event the console
 * records. Only people the Work's Profile lists as approvers may decide; a missing actor never may. The answer says
 * what happened, to be shown back where the command was written.
 */
export function approvalCommandHandler(deps: {
  findWork: (integrationId: string, resource: ApprovalRequest["resource"]) => Work | undefined;
  approvers: (work: Work) => readonly string[];
  /** The steps that wait for the owner right now, requirements first. */
  awaiting: (work: Work) => AwaitingStep[];
  record: (event: ApprovalEvent) => { recorded: boolean };
  followUp: (workId: string, prompt: string, key: string) => Promise<unknown>;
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
    const waiting = deps.awaiting(work);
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
    const result = deps.record({
      type: granted ? "approval.granted" : "approval.rejected",
      workId: work.id,
      step: target.step,
      ...(target.target !== undefined && { target: target.target }),
      ...(target.revision !== undefined && { revision: target.revision }),
      actor: request.actorId,
      ...(request.command.note && { note: request.command.note }),
      at: (deps.now?.() ?? new Date()).toISOString(),
    });
    if (!result.recorded) return { message: `The ${target.step} was already decided.` };
    // A feedback decision starts or skips its Task by itself: a turn of the coordinator would repeat it.
    if (target.step !== "feedback")
      await deps.followUp(
        work.id,
        followUpText(target.step, granted, request.command.note),
        `approval:${work.id}:${target.step}:${target.revision ?? ""}:${request.command.decision}`,
      );
    return { message: `${granted ? "Approved" : "Rejected"} the ${target.step}.` };
  };
}
