import type { AwaitingStep } from "./situation.js";
/**
 * Autonomy per step and the single approval event (ADR 0016, design v3 section 3).
 * Pure: the Profile supplies the modes, adapters (console, Linear, chat) emit the events.
 */

export const AUTONOMY_STEPS = [
  "requirements",
  "plan",
  "execution",
  "publish",
  "pr",
  "feedback",
  "merge",
] as const;
export type AutonomyStep = (typeof AUTONOMY_STEPS)[number];
export type AutonomyMode = "auto" | "approve" | "off";
export type AutonomySettings = Partial<Record<AutonomyStep, AutonomyMode>>;

/** Used when a Profile omits a step. `pr` is `auto` only behind the verification gate (see `prRequiresVerification`). */
export const DEFAULT_AUTONOMY: Readonly<Record<AutonomyStep, AutonomyMode>> = {
  requirements: "auto",
  plan: "approve",
  execution: "auto",
  publish: "auto",
  pr: "auto",
  feedback: "auto",
  merge: "approve",
};

export class AutonomyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AutonomyError";
  }
}

/** Rejects unknown steps and modes, and `merge: auto`: merging is always a human decision. */
export function validateAutonomy(settings: unknown): AutonomySettings {
  if (settings === undefined) return {};
  if (!settings || typeof settings !== "object" || Array.isArray(settings))
    throw new AutonomyError("autonomy must be an object");
  const result: AutonomySettings = {};
  for (const [step, mode] of Object.entries(settings)) {
    if (!(AUTONOMY_STEPS as readonly string[]).includes(step))
      throw new AutonomyError(`Unknown step ${step}`);
    if (mode !== "auto" && mode !== "approve" && mode !== "off")
      throw new AutonomyError(`Invalid mode for ${step}`);
    if (step === "merge" && mode === "auto")
      throw new AutonomyError("merge cannot be auto: merging is always human");
    result[step as AutonomyStep] = mode;
  }
  return result;
}

/** Repository override wins over the Profile, which wins over the defaults. Only `publish` and `pr` concern one repository. */
export function resolveMode(
  step: AutonomyStep,
  profile: AutonomySettings,
  repository?: AutonomySettings,
): AutonomyMode {
  return repository?.[step] ?? profile[step] ?? DEFAULT_AUTONOMY[step];
}

/** `pr` in `auto` mode still needs a passing verification on the current HEAD (ADR 0005). */
export function prRequiresVerification(mode: AutonomyMode): boolean {
  return mode === "auto";
}

export type ApprovalKind = "approval.granted" | "approval.rejected";
export interface ApprovalEvent {
  type: ApprovalKind;
  workId: string;
  step: AutonomyStep;
  /** A Task id when the step applies to one Task. */
  target?: string;
  /** Requirements or plan revision approved. */
  revision?: number;
  actor: string;
  note?: string;
  at: string;
}

/** One decision per (Work, step, target, revision): a second grant of the same thing is ignored. */
export function approvalKey(event: Pick<ApprovalEvent, "workId" | "step" | "target" | "revision">) {
  return [event.workId, event.step, event.target ?? "", event.revision ?? ""].join("|");
}

export type StepDecision =
  | { action: "proceed" }
  | { action: "skip" }
  | { action: "wait" }
  | { action: "rejected"; note?: string };

/**
 * What a step does given its mode and the decision recorded for it. Silence is never consent: in `approve`
 * mode with no decision the step waits.
 */
export function decideStep(mode: AutonomyMode, decision?: ApprovalEvent): StepDecision {
  if (mode === "off") return { action: "skip" };
  if (mode === "auto") return { action: "proceed" };
  if (!decision) return { action: "wait" };
  return decision.type === "approval.granted"
    ? { action: "proceed" }
    : { action: "rejected", note: decision.note };
}

export interface ReminderState {
  waitingSince: number;
  lastReminderAt?: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * A Work waiting for approval is reminded once after `afterMs` and then at most daily. There is no timeout
 * that approves or rejects.
 */
export function shouldRemind(state: ReminderState, now: number, afterMs: number): boolean {
  if (state.lastReminderAt === undefined) return now - state.waitingSince >= afterMs;
  return now - state.lastReminderAt >= DAY_MS;
}

/** The mode of a step for a Work, from the latest version of its Profile; defaults when the Profile is not stored. */
export const stepMode = (
  step: Parameters<typeof resolveMode>[0],
  autonomy: Parameters<typeof resolveMode>[1] | undefined,
): AutonomyMode => resolveMode(step, autonomy ?? {});

/**
 * Why a step may not run now, or null (ADR 0016): `off` never runs, `approve` needs an approval recorded for it,
 * `auto` runs. Silence is never consent, and a rejection stays a rejection until a new decision is recorded.
 */
export function stepBlocked(
  step: string,
  mode: AutonomyMode,
  decision: { type: "approval.granted" | "approval.rejected"; note?: string } | undefined,
): string | null {
  if (mode === "auto") return null;
  if (mode === "off") return `The ${step} step is turned off for this Work.`;
  if (decision?.type === "approval.granted") return null;
  if (decision?.type === "approval.rejected")
    return `The ${step} step was rejected${decision.note ? `: ${decision.note}` : ""}. Revise and ask the owner again.`;
  return `The ${step} step needs the owner's approval: say so and end the turn; you will be told when it is approved.`;
}

/** An approval written as a command in a tracker or chat (`/approve`, `/reject`, ADR 0016). */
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
