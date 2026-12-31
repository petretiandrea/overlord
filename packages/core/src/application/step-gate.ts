import {
  awaitingSteps,
  decideStep,
  resolveMode,
  stepBlocked,
  type ApprovalEvent,
  type AutonomyMode,
  type AutonomySettings,
  type AutonomyStep,
  type AwaitingStep,
  type PlanView,
  type Requirement,
  type Task,
  type TaskPlan,
  type Work,
} from "../domain/index.js";
import { requirementsRevision } from "./plan-view.js";

export interface StepGateSources {
  plan: (workId: string) => TaskPlan;
  requirements: (workId: string) => readonly Requirement[];
  /** The autonomy in force for a Work and, when named, for one of its repositories; absent means the defaults. */
  autonomy: (work: Work, repository?: string) => AutonomySettings | undefined;
  /** The repositories attached to a Work. */
  repositories: (workId: string) => readonly string[];
  /** One decision per (Work, step, target, revision): the first one recorded wins. */
  approvals: {
    find(
      workId: string,
      step: AutonomyStep,
      target?: string,
      revision?: number,
    ): ApprovalEvent | undefined;
    record(event: ApprovalEvent): { event: ApprovalEvent; recorded: boolean };
    list(workId: string): ApprovalEvent[];
  };
  /** How a Work goes on after a decision. */
  work: {
    followUp: (workId: string, prompt: string, key: string) => Promise<unknown>;
    reopen: (workId: string) => void;
  };
}

/**
 * The steps of a Work that the owner gates (ADR 0016): how each one is run, what waits for a decision and what a
 * decision sets off. The console, the trackers, the reminders, the scheduler and publishing all ask here, so they
 * cannot disagree.
 */
export class StepGate {
  constructor(private readonly sources: StepGateSources) {}

  /** How a step is run. Only `publish` and `pr` concern one repository. */
  mode(step: AutonomyStep, work: Work, repository?: string): AutonomyMode {
    return resolveMode(step, this.sources.autonomy(work, repository) ?? {});
  }

  /**
   * The `publish` mode of the Work as a whole, for asking the owner: `approve` when any attached repository needs
   * it. Before the first checkout it is the Profile's.
   */
  publishMode(work: Work): AutonomyMode {
    const repositories = this.sources.repositories(work.id);
    const modes = (repositories.length ? repositories : [undefined]).map((repository) =>
      this.mode("publish", work, repository),
    );
    return modes.includes("approve") ? "approve" : modes.includes("auto") ? "auto" : "off";
  }

  /** What the owner is asked about a Work right now: its plan, its requirements and which of them wait. */
  describe(work: Work): PlanView {
    const plan = this.sources.plan(work.id);
    const requirements = this.sources.requirements(work.id);
    const revision = requirementsRevision(requirements);
    const requirementsDecision = this.decision(work, "requirements", undefined, revision);
    const publishDecision = this.decision(work, "publish");
    return {
      plan,
      requirements,
      requirementsRevision: revision,
      requirementsDecision: requirementsDecision ?? null,
      awaitingRequirements:
        requirements.length > 0 &&
        decideStep(this.mode("requirements", work), requirementsDecision).action === "wait",
      mode: this.mode("plan", work),
      decision: this.decision(work, "plan", undefined, plan.revision) ?? null,
      // Signal Tasks are gated by `feedback`, not by the plan.
      awaitingDecision:
        plan.tasks.some((task) => !task.signal) && this.plan(work, plan.revision) === "wait",
      publishDecision: publishDecision ?? null,
      awaitingPublish: decideStep(this.publishMode(work), publishDecision).action === "wait",
      awaitingFeedback: plan.tasks.flatMap((task) =>
        task.signal &&
        (task.status === "pending" || task.status === "ready") &&
        this.feedbackGate(work, task) === "wait"
          ? [{ taskId: task.id, title: task.title, revision: task.signal.revision }]
          : [],
      ),
      mayStart: this.mayStart(work, plan),
    };
  }

  /** The steps that wait for a decision, requirements first. */
  awaiting(work: Work): AwaitingStep[] {
    return awaitingSteps(this.describe(work));
  }

  /**
   * Whether the plan's Tasks may start: its step and the requirements' allow it. Silence is never consent, and an
   * edited plan or set of requirements is a new revision, so it asks again.
   */
  mayStart(work: Work, plan: TaskPlan): boolean {
    return this.requirementsSettled(work) && this.plan(work, plan.revision) === "proceed";
  }

  /** Whether a signal Task may start, according to the `feedback` step (ADR 0021). */
  feedbackGate(work: Work, task: Task): "start" | "wait" | "skip" {
    if (!task.signal) return "wait";
    const { action } = decideStep(
      this.mode("feedback", work),
      this.decision(work, "feedback", task.id, task.signal.revision),
    );
    return action === "proceed" ? "start" : action === "wait" ? "wait" : "skip";
  }

  /** What the owner wrote when deciding this plan revision. */
  planNote(work: Work, revision: number): string | undefined {
    return this.decision(work, "plan", undefined, revision)?.note;
  }

  /** Why a repository of the Work may not be published or get a pull request now, or null. */
  blocked(step: "publish" | "pr", work: Work, repository?: string): string | null {
    const reason = stepBlocked(step, this.mode(step, work, repository), this.decision(work, step));
    return reason && repository ? `${repository}: ${reason}` : reason;
  }

  decisions(workId: string): ApprovalEvent[] {
    return this.sources.approvals.list(workId);
  }

  /**
   * Records a decision and continues the Work; a repeat answers with the decision in force and sets off nothing.
   *
   * A feedback decision starts or skips its Task by itself, and the scheduler runs the Tasks of an approved plan: a
   * turn of the coordinator would repeat that work. An approved plan still reopens a parked or closed Work, or
   * nothing would run it. Every other decision starts a turn, so the agent proceeds or revises.
   */
  async decide(event: ApprovalEvent, key: string) {
    const result = this.sources.approvals.record(event);
    const { step, workId, note } = event;
    const granted = event.type === "approval.granted";
    if (!result.recorded || step === "feedback") return result;
    if (step === "plan" && granted) this.sources.work.reopen(workId);
    else await this.sources.work.followUp(workId, followUpText(step, granted, note), key);
    return result;
  }

  private decision(work: Work, step: AutonomyStep, target?: string, revision?: number) {
    return this.sources.approvals.find(work.id, step, target, revision);
  }

  private plan(work: Work, revision: number) {
    return decideStep(this.mode("plan", work), this.decision(work, "plan", undefined, revision))
      .action;
  }

  /** False while the requirements wait for the owner (or were rejected); true when none, decided or skipped. */
  private requirementsSettled(work: Work): boolean {
    const requirements = this.sources.requirements(work.id);
    if (requirements.length === 0) return true;
    const { action } = decideStep(
      this.mode("requirements", work),
      this.decision(work, "requirements", undefined, requirementsRevision(requirements)),
    );
    return action === "proceed" || action === "skip";
  }
}

/** What the agent is told when a step is decided. */
function followUpText(step: AutonomyStep, granted: boolean, note?: string): string {
  const reason = note ? (granted ? " Note: " : " Reason: ") + note : "";
  if (granted) return `Step "${step}" approved. Proceed.` + reason;
  return `Step "${step}" rejected.` + reason + " Revise it and ask for approval again.";
}
