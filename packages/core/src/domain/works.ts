/**
 * The state machine of a Work. Pure: no I/O. `Work.status` is read-only, so a status changes only through
 * `transitionWork`; persistence stores what it returns.
 */
import { EnvironmentError } from "./environment-policy.js";
import type { Work } from "./orchestration.js";

export type WorkStatus = Work["status"];

/** The Work accepts input and may have executions. */
export const OPEN_WORK_STATUSES: readonly WorkStatus[] = ["open", "in_progress", "waiting"];
/** Parked after a failure until the owner retries or closes it: neither open nor closed. */
export const ATTENTION_WORK_STATUSES: readonly WorkStatus[] = ["failed", "needs_attention"];
/** Over: only an explicit reopen brings the Work back. */
export const CLOSED_WORK_STATUSES: readonly WorkStatus[] = ["completed", "canceled"];

type HasStatus = Pick<Work, "status">;
export const isOpenWork = ({ status }: HasStatus) => OPEN_WORK_STATUSES.includes(status);
export const needsAttention = ({ status }: HasStatus) => ATTENTION_WORK_STATUSES.includes(status);
export const isClosedWork = ({ status }: HasStatus) => CLOSED_WORK_STATUSES.includes(status);

/** The statuses each status may move to. Nothing moves back to `open`, which only a new Work has. */
export const WORK_TRANSITIONS: Readonly<Record<WorkStatus, readonly WorkStatus[]>> = {
  open: ["in_progress", "waiting", "needs_attention", "failed", "completed", "canceled"],
  in_progress: ["waiting", "needs_attention", "failed", "completed", "canceled"],
  waiting: ["in_progress", "needs_attention", "failed", "completed", "canceled"],
  failed: ["waiting", "needs_attention", "completed", "canceled"],
  needs_attention: ["waiting", "completed", "canceled"],
  completed: ["waiting"],
  canceled: ["waiting"],
};

/**
 * The Work in its new status. Closing records `closedAt`, reopening clears it. Staying in the same status is not
 * a transition and returns the Work as it is; a move the table does not allow throws a `conflict`.
 */
export function transitionWork(work: Work, to: WorkStatus, now: string): Work {
  if (work.status === to) return work;
  if (!WORK_TRANSITIONS[work.status].includes(to))
    throw new EnvironmentError("conflict", `Cannot move a ${work.status} Work to ${to}`);
  const next: Work = { ...work, status: to };
  if (isClosedWork(next)) return { ...next, closedAt: now };
  return isClosedWork(work) ? { ...next, closedAt: null } : next;
}
