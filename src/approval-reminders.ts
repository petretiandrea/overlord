import {
  decideStep,
  shouldRemind,
  type ApprovalEvent,
  type AutonomyMode,
  type ReminderState,
  type TaskPlan,
  type Work,
} from "@overlord/core/domain";

/**
 * Reminds the owner of a plan that still waits for a decision (ADR 0016): once after the Profile's delay, then at
 * most daily, as a comment on the Work's own resource. Nothing is decided by the passing of time: a reminder only
 * asks again. The wait starts when the plan revision was first seen waiting, kept across restarts.
 */
export class ApprovalReminders {
  constructor(
    private readonly options: {
      openWorks: () => Work[];
      plan: (workId: string) => TaskPlan;
      planMode: (work: Work) => AutonomyMode;
      planDecision: (workId: string, revision: number) => ApprovalEvent | undefined;
      afterMs: (work: Work) => number;
      state: {
        get(workId: string, revision: number): ReminderState | undefined;
        save(workId: string, revision: number, state: ReminderState): void;
      };
      /** Posts the comment; throws when it cannot. */
      remind: (work: Work, body: string, key: string) => Promise<void>;
      now?: () => number;
    },
  ) {}

  /** Returns how many reminders were sent; a failed delivery is retried on the next tick. */
  async tick(): Promise<number> {
    const now = (this.options.now ?? Date.now)();
    let sent = 0;
    for (const work of this.options.openWorks()) {
      const plan = this.options.plan(work.id);
      if (!plan.tasks.length) continue;
      const decision = this.options.planDecision(work.id, plan.revision);
      if (decideStep(this.options.planMode(work), decision).action !== "wait") continue;
      const known = this.options.state.get(work.id, plan.revision);
      if (!known) {
        this.options.state.save(work.id, plan.revision, { waitingSince: now });
        continue;
      }
      if (!shouldRemind(known, now, this.options.afterMs(work))) continue;
      const count = known.lastReminderAt === undefined ? 1 : 2;
      try {
        await this.options.remind(
          work,
          `The plan of this Work (revision ${plan.revision}, ${plan.tasks.length} Tasks) is waiting for your approval. Open the Work in Overlord to approve or reject it; nothing starts until you decide.`,
          `reminder:${work.id}:${plan.revision}:${now}:${count}`,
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
