import type { AutonomyStep } from "@overlord/core/domain";

/** What the agent is told when a step is decided; the next turn starts so it proceeds or revises. */
export function followUpText(step: AutonomyStep, granted: boolean, note?: string): string {
  const reason = note ? (granted ? " Note: " : " Reason: ") + note : "";
  if (granted) return `Step "${step}" approved. Proceed.` + reason;
  return `Step "${step}" rejected.` + reason + " Revise it and ask for approval again.";
}

/**
 * What a recorded decision sets off. A feedback decision starts or skips its Task by itself, and the scheduler runs
 * the Tasks of an approved plan: a turn of the coordinator would repeat that work. An approved plan still reopens a
 * parked or closed Work, or nothing would run it.
 */
export async function continueAfterDecision(
  service: {
    followUp: (workId: string, prompt: string, key: string) => Promise<unknown>;
    reopen: (workId: string) => void;
  },
  workId: string,
  decision: { step: AutonomyStep; granted: boolean; note?: string },
  key: string,
) {
  const { step, granted, note } = decision;
  if (step === "feedback") return;
  if (step === "plan" && granted) service.reopen(workId);
  else await service.followUp(workId, followUpText(step, granted, note), key);
}
