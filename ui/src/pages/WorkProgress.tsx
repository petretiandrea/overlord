import { CheckCircle2, Circle, Loader2, XCircle } from "lucide-react";
import type { WorkDetail } from "./WorkDetail";

export type StepState = "done" | "current" | "todo" | "failed";
export interface ProgressStep {
  id: string;
  label: string;
  state: StepState;
}
export interface NextAction {
  /** Who has to move: the person, or nobody (Overlord and the agent are working). */
  who: "you" | "nobody";
  title: string;
  text: string;
}

const active = ["queued", "provisioning", "running"];

/**
 * The path of one Work in plain steps, plus what is needed from the person right now.
 * Pure on purpose: the console only renders it.
 */
export function workProgress(detail: WorkDetail): { steps: ProgressStep[]; next: NextAction } {
  const { work, executions, outbox } = detail;
  const last = executions.at(-1);
  const failed = ["failed", "needs_attention"].includes(work.status);
  const closed = ["completed", "canceled"].includes(work.status);
  const pendingApproval = work.approval?.status === "pending";
  const started = executions.some((item) => !["queued", "provisioning"].includes(item.status));
  const provisioning = last?.status === "provisioning";
  const running = last?.status === "running";
  const delivering = outbox.some((item) => ["pending", "sending"].includes(item.status));
  const deliveryFailed = outbox.some((item) => ["failed", "needs_attention"].includes(item.status));
  const ran = executions.some((item) => item.status === "succeeded");
  const checks = work.verifications ?? [];

  const steps: ProgressStep[] = [
    { id: "request", label: "Request received", state: "done" },
    {
      id: "environment",
      label: "Environment ready",
      state: started ? "done" : failed && !started ? "failed" : provisioning ? "current" : "todo",
    },
    ...(work.approval
      ? [
          {
            id: "approval",
            label: "Plan approved",
            state:
              work.approval.status === "approved"
                ? ("done" as const)
                : work.approval.status === "rejected"
                  ? ("failed" as const)
                  : ("current" as const),
          },
        ]
      : []),
    {
      id: "agent",
      label: "Agent working",
      state: running ? "current" : ran || closed ? "done" : failed && started ? "failed" : "todo",
    },
    ...(checks.length
      ? [
          {
            id: "verify",
            label: "Checks",
            state: checks.some((check) => check.status === "failed")
              ? ("failed" as const)
              : checks.every((check) => check.status === "passed")
                ? ("done" as const)
                : ("current" as const),
          },
        ]
      : []),
    {
      id: "delivery",
      label: "Result delivered",
      state: deliveryFailed
        ? "failed"
        : delivering
          ? "current"
          : ran && !active.includes(last?.status ?? "")
            ? "done"
            : "todo",
    },
  ];

  let next: NextAction;
  if (pendingApproval)
    next = {
      who: "you",
      title: "Approve or reject the plan",
      text: "The agent has proposed a plan and is waiting for your decision before publishing anything. You can find the plan in the “Plan approval required” box below.",
    };
  else if (failed) {
    const error = last?.error ?? "";
    next = /blueprint|Docker environment|configuration accepts/i.test(error)
      ? {
          who: "you",
          title: "Fix the environment and retry",
          text: "The selected environment has a definition that is no longer valid (the blueprint is missing). Open it under Environments, save it with a blueprint, then press “Retry request”: the Work restarts with the updated environment.",
        }
      : {
          who: "you",
          title: "Read the error and retry",
          text: `${error || "The Work stopped."} Once you have fixed the cause, press “Retry request”: the request and its history are kept.`,
        };
  } else if (deliveryFailed)
    next = {
      who: "you",
      title: "A delivery did not succeed",
      text: "The Work finished but the result did not reach its destination. The recovery points show how to retry without redoing the Work.",
    };
  else if (closed)
    next = {
      who: "you",
      title: "Finished: review the result",
      text: "Review the results below. To continue, write a new message: the Work restarts with the same files.",
    };
  else if (running)
    next = {
      who: "nobody",
      title: "Nothing to do for now",
      text: "The agent is working. You can add context: it will be read on the next turn.",
    };
  else if (provisioning)
    next = {
      who: "nobody",
      title: "Nothing to do for now",
      text: "Preparing the environment. The first time can take a few minutes (building the image).",
    };
  else if (delivering)
    next = {
      who: "nobody",
      title: "Nothing to do for now",
      text: "Delivering the result (comment, pull request).",
    };
  else
    next = {
      who: "nobody",
      title: "Waiting for a turn",
      text: "The Work is queued and will start as soon as there is free capacity.",
    };
  return { steps, next };
}

const icon = (state: StepState) =>
  state === "done" ? (
    <CheckCircle2 size={16} />
  ) : state === "current" ? (
    <Loader2 size={16} className="spin" />
  ) : state === "failed" ? (
    <XCircle size={16} />
  ) : (
    <Circle size={16} />
  );

export function WorkProgress({ detail }: { detail: WorkDetail }) {
  const { steps, next } = workProgress(detail);
  return (
    <section className="work-progress" aria-label="Work progress">
      <ol className="progress-steps">
        {steps.map((step) => (
          <li key={step.id} className={`progress-step progress-${step.state}`}>
            {icon(step.state)} {step.label}
          </li>
        ))}
      </ol>
      <p className={`next-action next-${next.who}`}>
        <strong>{next.who === "you" ? "Your turn: " : ""}</strong>
        <strong>{next.title}.</strong> {next.text}
      </p>
    </section>
  );
}
