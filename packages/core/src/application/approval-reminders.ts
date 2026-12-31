import { shouldRemind, type PlanView, type ReminderState, type Work } from "../domain/index.js";

/**
 * Reminds the owner of a plan that still waits for a decision (ADR 0016): once after the Profile's delay, then at
 * most daily, as a comment on the Work's own resource. Nothing is decided by the passing of time: a reminder only
 * asks again. The wait starts when the plan revision was first seen waiting, kept across restarts.
 */
export class ApprovalReminders {
  constructor(
    private readonly options: {
      openWorks: () => Work[];
      /** The same answer the console shows (`StepGate.describe`). */
      view: (work: Work) => PlanView;
      afterMs: (work: Work) => number;
      state: {
        get(workId: string, revision: number): ReminderState | undefined;
        save(workId: string, revision: number, state: ReminderState): void;
      };
      /**
       * Queues the comment for delivery; throws when it may not be sent. A key already queued adds
       * nothing.
       */
      remind: (work: Work, body: string, key: string) => void;
      now?: () => number;
    },
  ) {}

  /** Returns how many reminders were queued; a refused one is tried again on the next tick. */
  tick(): number {
    const now = (this.options.now ?? Date.now)();
    let sent = 0;
    for (const work of this.options.openWorks()) {
      const { plan, awaitingDecision } = this.options.view(work);
      if (!awaitingDecision) continue;
      const known = this.options.state.get(work.id, plan.revision);
      if (!known) {
        this.options.state.save(work.id, plan.revision, { waitingSince: now });
        continue;
      }
      if (!shouldRemind(known, now, this.options.afterMs(work))) continue;
      try {
        this.options.remind(
          work,
          `The plan of this Work (revision ${plan.revision}, ${plan.tasks.length} Tasks) is waiting for your approval. Open the Work in Overlord to approve or reject it; nothing starts until you decide.`,
          // Named after the reminder before it, not after the clock: a stop between queuing and saving
          // the state below cannot queue it twice.
          `reminder:${work.id}:${plan.revision}:${known.lastReminderAt ?? "first"}`,
        );
      } catch {
        continue;
      }
      this.options.state.save(work.id, plan.revision, { ...known, lastReminderAt: now });
      sent += 1;
    }
    return sent;
  }
}
