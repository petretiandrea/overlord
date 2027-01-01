import type { Work } from "@overlord/core/domain";

/** Puts a stored Work straight into a status, skipping the state machine: `Work.status` is read-only. */
export function forceStatus(work: Work, status: Work["status"]) {
  (work as { status: Work["status"] }).status = status;
}
