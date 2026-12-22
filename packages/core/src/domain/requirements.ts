/**
 * Requirements of a Work: acceptance criteria drafted by an agent and approved by the owner
 * (design v3 section 5). Deliberately light: id, text, a simple status, no revisions, no mandatory format.
 * Pure: persistence and tools sit on top.
 */
import type { Task, TaskPlan } from "./tasks.js";

export type RequirementStatus = "open" | "done" | "waived";
export type RequirementSource = "agent" | "owner" | "checklist";
export type RequirementActor = "agent" | "owner";

export interface Requirement {
  id: string;
  workId: string;
  text: string;
  status: RequirementStatus;
  source: RequirementSource;
  /** Evidence note when closed as done (what was checked, or the check that passed). */
  evidence?: string;
  /** Optional links to recorded verifications (`WorkVerification.id`). */
  checkRefs: string[];
  createdAt: string;
  updatedAt: string;
}

export type RequirementErrorCode =
  "unknown_requirement" | "invalid_text" | "evidence_required" | "owner_required" | "too_many";

export class RequirementError extends Error {
  constructor(
    readonly code: RequirementErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "RequirementError";
  }
}

export const MAX_REQUIREMENTS = 50;

export interface RequirementDraft {
  text: string;
  source?: RequirementSource;
}

/**
 * Replaces the open proposal with the given drafts. Requirements already `done` or `waived` are kept as they
 * are; ids of the new ones come from `newId`. Returns the full list for the Work.
 */
export function proposeRequirements(
  existing: readonly Requirement[],
  workId: string,
  drafts: readonly RequirementDraft[],
  now: string,
  newId: () => string,
): Requirement[] {
  const kept = existing.filter((requirement) => requirement.status !== "open");
  const added = drafts.map((draft): Requirement => {
    const text = draft.text.trim();
    if (!text || text.length > 1000)
      throw new RequirementError("invalid_text", "A requirement needs 1 to 1000 characters");
    return {
      id: newId(),
      workId,
      text,
      status: "open",
      source: draft.source ?? "agent",
      checkRefs: [],
      createdAt: now,
      updatedAt: now,
    };
  });
  if (kept.length + added.length > MAX_REQUIREMENTS)
    throw new RequirementError("too_many", `At most ${MAX_REQUIREMENTS} requirements per Work`);
  return [...kept, ...added];
}

export interface RequirementUpdate {
  text?: string;
  status?: RequirementStatus;
  evidence?: string;
  checkRefs?: string[];
}

/**
 * Updates one requirement. An agent may mark `done` only with an evidence note or a linked check; `waived`
 * is the owner's decision. Editing the text of a requirement is allowed to both.
 */
export function updateRequirement(
  requirements: readonly Requirement[],
  id: string,
  update: RequirementUpdate,
  actor: RequirementActor,
  now: string,
): Requirement[] {
  const target = requirements.find((requirement) => requirement.id === id);
  if (!target) throw new RequirementError("unknown_requirement", `Unknown requirement ${id}`);
  const next: Requirement = { ...target, checkRefs: [...target.checkRefs], updatedAt: now };
  if (update.text !== undefined) {
    const text = update.text.trim();
    if (!text || text.length > 1000)
      throw new RequirementError("invalid_text", "A requirement needs 1 to 1000 characters");
    next.text = text;
  }
  if (update.checkRefs !== undefined) next.checkRefs = [...new Set(update.checkRefs)];
  if (update.evidence !== undefined) next.evidence = update.evidence.trim() || undefined;
  if (update.status !== undefined) {
    if (update.status === "waived" && actor !== "owner")
      throw new RequirementError("owner_required", "Only the owner can waive a requirement");
    if (update.status === "done" && actor === "agent" && !next.evidence && !next.checkRefs.length)
      throw new RequirementError(
        "evidence_required",
        "Marking a requirement done needs an evidence note or a linked check",
      );
    next.status = update.status;
  }
  return requirements.map((requirement) => (requirement.id === id ? next : requirement));
}

/** Non-blocking advice for the agent and the console; never prevents anything. */
export function requirementWarnings(requirements: readonly Requirement[]): string[] {
  const warnings: string[] = [];
  for (const requirement of requirements) {
    if (requirement.text.trim().length < 12)
      warnings.push(`${requirement.id}: very short, make it verifiable`);
    if (requirement.status === "done" && !requirement.checkRefs.length)
      warnings.push(`${requirement.id}: marked done with no linked check`);
  }
  return warnings;
}

/**
 * A changed requirement flags the Tasks that serve it as "maybe_stale". Nothing is blocked: the next turn
 * of an affected Task sees the flag. Returns the same plan object when nothing needed flagging.
 */
export function flagTasksForRequirement(
  plan: TaskPlan,
  requirementId: string,
  now: string,
): TaskPlan {
  let changed = false;
  const tasks = plan.tasks.map((task): Task => {
    if (!task.requirementIds.includes(requirementId) || task.flags.includes("maybe_stale"))
      return task;
    changed = true;
    return { ...task, flags: [...task.flags, "maybe_stale"], updatedAt: now };
  });
  return changed ? { ...plan, tasks } : plan;
}
