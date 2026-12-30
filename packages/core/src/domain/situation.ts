/**
 * What is going on with a Work: its Board stage, who moves next and what waits. Derived here once; the server
 * serves it and the console only renders it. Pure: no I/O.
 *
 * The types of what the server answers about a Work live here too, so the console does not copy them.
 */
import type { ApprovalEvent, AutonomyMode } from "./autonomy.js";
import type { EnvironmentRecord } from "./environment-policy.js";
import type { WorkspaceInstance } from "./execution.js";
import type { ExecutionSession, OutboxRecord, ScheduledExecution } from "./execution-policy.js";
import type { Work, WorkInput, WorkPullRequest } from "./orchestration.js";
import type { RecoveryItem } from "./recovery.js";
import type { Requirement } from "./requirements.js";
import type { Task, TaskPlan } from "./tasks.js";
import { isClosedWork, needsAttention } from "./works.js";

/** What the owner is asked about a Work's plan right now (`GET /work/:id/plan`). */
export interface PlanView {
  plan: TaskPlan;
  requirements: readonly Requirement[];
  requirementsRevision: number;
  requirementsDecision: ApprovalEvent | null;
  awaitingRequirements: boolean;
  /** How the `plan` step is decided. */
  mode: AutonomyMode;
  decision: ApprovalEvent | null;
  awaitingDecision: boolean;
  publishDecision: ApprovalEvent | null;
  awaitingPublish: boolean;
  awaitingFeedback: { taskId: string; title: string; revision: number }[];
  /** Whether the plan's Tasks may start: its step and the requirements' allow it. Signal Tasks do not ask. */
  mayStart: boolean;
}

export interface AwaitingStep {
  step: "plan" | "requirements" | "publish" | "feedback";
  /** The Task a `feedback` decision is about. */
  target?: string;
  /** Absent for a step decided once per Work, like publishing. */
  revision?: number;
}

export type BoardStage = "requirements" | "plan" | "running" | "pull_request" | "done";

export interface TaskProgress {
  total: number;
  done: number;
  failed: number;
}

/** One Work as `GET /board` describes it: the column it belongs to and what waits for the owner. */
export interface BoardEntry {
  workId: string;
  stage: BoardStage;
  awaiting: AwaitingStep["step"][];
  progress: TaskProgress;
  pullRequests: WorkPullRequest[];
}

export type SituationTone =
  "completed" | "canceled" | "failed" | "provisioning" | "running" | "queued" | "succeeded";

export type StepState = "done" | "current" | "todo" | "failed";

export interface ProgressStep {
  id: "request" | "environment" | "agent" | "verify" | "delivery";
  label: string;
  state: StepState;
}

export interface NextAction {
  /** Who has to move: the person, or nobody (Overlord and the agent are working). */
  who: "you" | "nobody";
  title: string;
  text: string;
}

export interface WorkSituation {
  stage: BoardStage;
  state: {
    label: string;
    description: string;
    tone: SituationTone;
    /** When the running agent last did something; the reader formats it in its own time zone. */
    activityAt?: string;
  };
  next: NextAction;
  steps: ProgressStep[];
  /** The decisions that wait for the owner, requirements first. */
  awaiting: AwaitingStep[];
  progress: TaskProgress;
}

/** A Work as `GET /work/:id` and its event stream send it. */
export interface WorkDetail {
  work: Work;
  inputs: WorkInput[];
  session: ExecutionSession;
  executions: ScheduledExecution[];
  outbox: OutboxRecord[];
  workspace: WorkspaceInstance | null;
  environments: EnvironmentRecord[];
  recovery: RecoveryItem[];
  situation: WorkSituation;
}

/** One checkout's uncommitted changes, from `GET /work/:id/diff`. */
export interface CheckoutDiff {
  checkoutId: string;
  repository: string;
  branch: string;
  diff: string;
  truncated: boolean;
}

export const isActiveExecution = ({ status }: Pick<ScheduledExecution, "status">) =>
  status === "queued" || status === "provisioning" || status === "running";
export const isPendingDelivery = ({ status }: Pick<OutboxRecord, "status">) =>
  status === "pending" || status === "sending";
export const isFailedDelivery = ({ status }: Pick<OutboxRecord, "status">) =>
  status === "failed" || status === "needs_attention";

/** How each decision the owner can be asked for is named. */
export const DECISION_LABELS: Readonly<Record<AwaitingStep["step"], string>> = {
  requirements: "Approve requirements",
  plan: "Approve plan",
  publish: "Approve publishing",
  feedback: "Decide on review feedback",
};

const isSettledTask = ({ status }: Pick<Task, "status">) =>
  status === "done" || status === "skipped";

export function awaitingSteps(view: PlanView): AwaitingStep[] {
  return [
    ...(view.awaitingRequirements
      ? [{ step: "requirements" as const, revision: view.requirementsRevision }]
      : []),
    ...(view.awaitingDecision ? [{ step: "plan" as const, revision: view.plan.revision }] : []),
    ...(view.awaitingPublish ? [{ step: "publish" as const }] : []),
    ...view.awaitingFeedback.map(({ taskId, revision }) => ({
      step: "feedback" as const,
      target: taskId,
      revision,
    })),
  ];
}

/**
 * The Board column a Work belongs to: no plan yet means its requirements are being written, a plan nobody
 * started (or one waiting for the owner) is "plan", started Tasks mean "running", and once every Task is done
 * and a pull request is open the Work waits for its review.
 */
export function boardStage(
  work: Work,
  view: Pick<PlanView, "plan" | "awaitingDecision">,
): BoardStage {
  if (isClosedWork(work)) return "done";
  const tasks = view.plan.tasks;
  if (!tasks.length) return "requirements";
  if (view.awaitingDecision) return "plan";
  if (!tasks.some((task) => ["running", "done", "failed", "conflict"].includes(task.status)))
    return "plan";
  const finished = tasks.every(isSettledTask);
  return finished && (work.pullRequests?.length ?? 0) > 0 ? "pull_request" : "running";
}

export function taskProgress(tasks: readonly Task[]): TaskProgress {
  return {
    total: tasks.length,
    done: tasks.filter(isSettledTask).length,
    failed: tasks.filter((task) => task.status === "failed" || task.status === "conflict").length,
  };
}

export interface SituationFacts {
  work: Work;
  inputs: readonly Pick<WorkInput, "sequence">[];
  executions: readonly ScheduledExecution[];
  outbox: readonly OutboxRecord[];
  plan: PlanView;
}

/** A Task will start by itself. A `pending` one does not count: it waits on others, which may never finish. */
const hasTasksToStart = (view: PlanView) =>
  view.plan.tasks.some((task) => task.status === "ready" && (!!task.signal || view.mayStart));

const nothingToDo = (text: string): NextAction => ({
  who: "nobody",
  title: "Nothing to do for now",
  text,
});
const yourTurn = (title: string, text: string): NextAction => ({ who: "you", title, text });

/** The one thing that describes the Work now; the first that applies wins. */
function headline(
  facts: SituationFacts,
  awaiting: readonly AwaitingStep[],
): Pick<WorkSituation, "state" | "next"> {
  const { work, inputs, executions, outbox, plan } = facts;
  const last = executions.at(-1);
  const running = executions.filter((item) => item.status === "running").at(-1);

  const attention = (): Pick<WorkSituation, "state" | "next"> => ({
    state: {
      label: "Needs attention",
      description: last?.error ?? "Check the conversation and failed actions before retrying.",
      tone: "failed",
    },
    next:
      last?.failureReason === "environment_definition"
        ? yourTurn(
            "Fix the environment and retry",
            "The selected environment has a definition that is no longer valid. Open it under Environments, save it with a blueprint, then press “Retry request”: the Work restarts with the updated environment.",
          )
        : yourTurn(
            "Read the error and retry",
            `${last?.error || "The Work stopped."} Once you have fixed the cause, press “Retry request”: the request and its history are kept.`,
          ),
  });
  const queued = (description: string): Pick<WorkSituation, "state" | "next"> => ({
    state: { label: "Queued", description, tone: "queued" },
    next: {
      who: "nobody",
      title: "Waiting for a turn",
      text: "The Work is queued and will start as soon as there is free capacity.",
    },
  });
  const waitingToStart = () =>
    queued("Request recorded. The agent will start as soon as a slot is available.");

  const deliveryFailed =
    !executions.some(isActiveExecution) && outbox.some(isFailedDelivery)
      ? yourTurn(
          "A delivery did not succeed",
          "The result did not reach its destination. The recovery points show how to retry without redoing the Work.",
        )
      : undefined;
  // Publishing can be decided ahead of time, so it never holds up what is already moving.
  const blocking = awaiting.find((entry) => entry.step !== "publish");
  const decide = (step: AwaitingStep["step"]) =>
    yourTurn(
      DECISION_LABELS[step],
      "Decide under “Tasks and requirements”, or ask for changes in the conversation.",
    );
  const waitingForDecision = (
    step: AwaitingStep["step"],
  ): Pick<WorkSituation, "state" | "next"> => ({
    state: {
      label: "Waiting for your decision",
      description: DECISION_LABELS[step] + ".",
      tone: "succeeded",
    },
    next: decide(step),
  });

  if (needsAttention(work)) return attention();
  if (isClosedWork(work)) {
    const completed = work.status === "completed";
    return {
      state: {
        label: completed ? "Work closed" : "Work stopped",
        description: completed
          ? "Files and conversation are kept. Send a new message to resume the Work."
          : "Files are kept. Send a new message to resume the Work.",
        tone: completed ? "completed" : "canceled",
      },
      next:
        deliveryFailed ??
        yourTurn(
          "Finished: review the result",
          "Review the results below. To continue, write a new message: the Work restarts with the same files.",
        ),
    };
  }
  if (running) {
    const tool = running.activity?.tool;
    return {
      state: {
        label: "Agent working",
        description: tool
          ? `${tool.label}: ${tool.status === "running" ? "in progress" : "completed"}.`
          : "Execution in progress. You can add context: the message will be processed in the next turn.",
        tone: "running",
        ...(tool && { activityAt: running.activity?.updatedAt }),
      },
      next: blocking
        ? decide(blocking.step)
        : nothingToDo(
            "The agent is working. You can add context: it will be read on the next turn.",
          ),
    };
  }
  if (executions.some((item) => item.status === "provisioning"))
    return {
      state: {
        label: "Preparing environment",
        description: "Preparing tools and file space for the agent.",
        tone: "provisioning",
      },
      next: nothingToDo(
        "Preparing the environment. The first time can take a few minutes (building the image).",
      ),
    };
  if (!executions.some(isActiveExecution) && outbox.some(isPendingDelivery))
    return {
      state: {
        label: "Sending results",
        description: "Work done; finishing publications and related updates.",
        tone: "running",
      },
      next: nothingToDo("Delivering the result (comment, pull request)."),
    };
  const consumed = Math.max(0, ...executions.map((item) => item.inputWatermark));
  if ((inputs.at(-1)?.sequence ?? 0) > consumed)
    return queued("New message recorded. It will be processed in the next turn.");
  if (executions.some((item) => item.status === "queued")) return waitingToStart();
  if (last?.status === "succeeded" && work.question)
    return {
      state: {
        label: "Waiting for your reply",
        description: work.question.text,
        tone: "succeeded",
      },
      next: yourTurn("Answer the question", "Reply below: the agent continues from your answer."),
    };
  if (deliveryFailed)
    return {
      state: {
        label: "Delivery failed",
        description: "The result did not reach its destination.",
        tone: "failed",
      },
      next: deliveryFailed,
    };
  if (blocking) return waitingForDecision(blocking.step);
  if (hasTasksToStart(plan)) return waitingToStart();
  if (awaiting.length) return waitingForDecision(awaiting[0].step);
  if (!last) return waitingToStart();
  if (last.status === "succeeded")
    return {
      state: {
        label: "Response available",
        description:
          "Read the result and checks. You can ask for changes in the same conversation.",
        tone: "succeeded",
      },
      next: yourTurn("Read the response", "Ask for changes below, or close the Work."),
    };
  return work.status === "in_progress" ? attention() : waitingToStart();
}

function progressSteps(facts: SituationFacts, failed: boolean): ProgressStep[] {
  const { work, executions, outbox } = facts;
  const started = executions.some((item) => !["queued", "provisioning"].includes(item.status));
  const running = executions.some((item) => item.status === "running");
  const provisioning = executions.some((item) => item.status === "provisioning");
  const ran = executions.some((item) => item.status === "succeeded");
  const checks = work.verifications ?? [];
  const checkState: StepState = checks.some((check) => check.status === "failed")
    ? "failed"
    : checks.every((check) => check.status === "passed")
      ? "done"
      : "current";
  return [
    { id: "request", label: "Request received", state: "done" },
    {
      id: "environment",
      label: "Environment ready",
      state: started ? "done" : failed ? "failed" : provisioning ? "current" : "todo",
    },
    {
      id: "agent",
      label: "Agent working",
      state: running
        ? "current"
        : ran || isClosedWork(work)
          ? "done"
          : failed && started
            ? "failed"
            : "todo",
    },
    ...(checks.length ? [{ id: "verify" as const, label: "Checks", state: checkState }] : []),
    {
      id: "delivery",
      label: "Result delivered",
      state: outbox.some(isFailedDelivery)
        ? "failed"
        : outbox.some(isPendingDelivery)
          ? "current"
          : ran && !executions.some(isActiveExecution)
            ? "done"
            : "todo",
    },
  ];
}

export function workSituation(facts: SituationFacts): WorkSituation {
  const awaiting = awaitingSteps(facts.plan);
  return {
    stage: boardStage(facts.work, facts.plan),
    ...headline(facts, awaiting),
    steps: progressSteps(facts, needsAttention(facts.work)),
    awaiting,
    progress: taskProgress(facts.plan.plan.tasks),
  };
}
