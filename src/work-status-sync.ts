import { createHash } from "node:crypto";
import type { ExternalActionPublisher } from "@overlord/core/application";
import type {
  ExternalAction,
  ScheduledExecution,
  Task,
  TaskPlan,
  Work,
} from "@overlord/core/domain";
import type { AwaitingStep } from "./approval-commands.js";

type PlanStatus = "pending" | "inProgress" | "completed" | "canceled";

const STILL_WORKING_AFTER_MS = 8 * 60 * 1000;
const TOOL_THROTTLE_MS = 20 * 1000;
const SETTLE_MS = 20 * 1000;
const ACTIVE = ["queued", "provisioning", "running"];

/** How a Task is shown in a tracker's plan. A failed Task waits for a retry, so it is not shown as running. */
export function planStatus(task: Pick<Task, "status">): PlanStatus {
  if (task.status === "running") return "inProgress";
  if (task.status === "done") return "completed";
  if (task.status === "skipped" || task.status === "failed" || task.status === "conflict")
    return "canceled";
  return "pending";
}

/** The plan as a tracker shows it: one line per Task, in plan order. */
export function planSteps(plan: TaskPlan): { content: string; status: PlanStatus }[] {
  return plan.tasks.map((task) => ({
    content:
      task.status === "failed"
        ? `${task.title} (failed, waiting for a retry)`
        : task.status === "conflict"
          ? `${task.title} (conflict, waiting for a decision)`
          : task.title,
    status: planStatus(task),
  }));
}

/** What the owner is asked, in words a tracker can show next to the choices. */
export function askForStep(
  step: AwaitingStep,
  plan: TaskPlan,
): { body: string; options: { label: string; value: string }[] } {
  const body =
    step.step === "requirements"
      ? "The requirements of this Work wait for your decision. Nothing starts until you approve them."
      : step.step === "plan"
        ? `The plan (${plan.tasks.length} Task${plan.tasks.length === 1 ? "" : "s"}) waits for your decision. Nothing starts until you approve it.`
        : "Publishing (push and pull request) waits for your decision. Nothing is published until you approve it.";
  return {
    body,
    options: [
      { label: `Approve the ${step.step}`, value: `/approve ${step.step}` },
      { label: `Reject the ${step.step}`, value: `/reject ${step.step}` },
    ],
  };
}

/**
 * Keeps what a tracker shows on a Work's own conversation true while the Work runs: the plan and how far it got,
 * the question that makes the conversation wait when a step needs the owner (so it is not shown as still
 * thinking), and a sign of life while the agent is quiet or runs a long tool. It only reads the Work's state and
 * publishes through the tracker's publisher; nothing is decided here. Every message has a key that does not change
 * while its content does not, so a restart or a repeated pass never says anything twice.
 */
export class WorkStatusSync {
  private readonly planned = new Map<string, string>();
  private readonly beat = new Map<string, number>();
  private readonly asked = new Set<string>();

  constructor(
    private readonly options: {
      openWorks: () => readonly Work[];
      plan: (workId: string) => TaskPlan;
      awaiting: (work: Work) => AwaitingStep[];
      executions: (workId: string) => readonly ScheduledExecution[];
      publisher: (integrationId: string) => ExternalActionPublisher | undefined;
      /** False when the Work's tracker may not be written to (credential not granted). */
      enabled: (work: Work) => boolean;
      now?: () => number;
    },
  ) {}

  /** Returns how many messages were sent; one that could not be delivered is retried on the next pass. */
  async tick(): Promise<number> {
    const now = (this.options.now ?? Date.now)();
    let sent = 0;
    const open = this.options.openWorks();
    const ids = new Set(open.map((work) => work.id));
    for (const key of [...this.planned.keys()]) if (!ids.has(key)) this.planned.delete(key);
    for (const work of open) {
      const publisher = this.options.publisher(work.integrationId);
      if (!publisher?.supports("session.plan") || !this.options.enabled(work)) continue;
      try {
        sent += await this.syncWork(work, publisher, now);
      } catch {
        // the next pass tries again
      }
    }
    return sent;
  }

  private async syncWork(work: Work, publisher: ExternalActionPublisher, now: number) {
    let sent = 0;
    const executions = this.options.executions(work.id);
    const active = executions.filter((entry) => ACTIVE.includes(entry.status));
    const plan = this.options.plan(work.id);

    if (plan.tasks.length) {
      const steps = planSteps(plan);
      const digest = hash(JSON.stringify(steps));
      if (this.planned.get(work.id) !== digest) {
        await this.send(publisher, work, "session.plan", `plan:${work.id}:${digest}`, {
          steps: JSON.stringify(steps),
        });
        this.planned.set(work.id, digest);
        sent += 1;
      }
    }

    const lastFinished = Math.max(
      0,
      ...executions.map((entry) => (entry.finishedAt ? Date.parse(entry.finishedAt) : 0)),
    );
    const waiting = this.options.awaiting(work)[0];
    // Only once the agent's last turn has been delivered, so the question is the last thing the conversation says.
    if (waiting && !active.length && now - lastFinished >= SETTLE_MS) {
      const key = `ask:${work.id}:${waiting.step}:${waiting.revision ?? ""}`;
      if (this.asked.has(key)) return sent;
      const ask = askForStep(waiting, plan);
      await this.send(publisher, work, "session.ask", key, {
        body: ask.body,
        options: JSON.stringify(ask.options),
      });
      this.asked.add(key);
      return sent + 1;
    }
    // The agent's own question, once its turn is over, so the conversation waits for the person.
    const question = work.question;
    if (!waiting && question && !active.length && now - lastFinished >= SETTLE_MS) {
      const key = `question:${work.id}:${question.askedAt}`;
      if (this.asked.has(key)) return sent;
      await this.send(publisher, work, "session.ask", key, {
        body: question.text,
        options: JSON.stringify(question.options.map((label) => ({ label, value: label }))),
      });
      this.asked.add(key);
      return sent + 1;
    }

    for (const execution of active) {
      if (execution.status !== "running") continue;
      const tool = execution.activity?.tool;
      const quietSince = Date.parse(execution.activity?.updatedAt ?? execution.createdAt);
      const last = this.beat.get(execution.id) ?? 0;
      if (tool?.status === "running" && now - last >= TOOL_THROTTLE_MS) {
        await this.send(
          publisher,
          work,
          "session.status",
          `tool:${execution.id}:${tool.label}:${hash(tool.detail ?? "")}:${Math.floor(now / TOOL_THROTTLE_MS)}`,
          // A tracker shows the tool's name next to what it works on; without the latter, the name alone.
          tool.detail ? { body: tool.detail, tool: tool.label } : { body: tool.label },
        );
        this.beat.set(execution.id, now);
        sent += 1;
      } else if (
        now - quietSince >= STILL_WORKING_AFTER_MS &&
        now - last >= STILL_WORKING_AFTER_MS
      ) {
        await this.send(
          publisher,
          work,
          "session.status",
          `beat:${execution.id}:${Math.floor(now / STILL_WORKING_AFTER_MS)}`,
          { body: "Still working on it." },
        );
        this.beat.set(execution.id, now);
        sent += 1;
      }
    }
    for (const id of [...this.beat.keys()])
      if (!executions.some((entry) => entry.id === id && entry.status === "running"))
        this.beat.delete(id);
    return sent;
  }

  private async send(
    publisher: ExternalActionPublisher,
    work: Work,
    kind: string,
    key: string,
    attributes: Record<string, string>,
  ) {
    const action: ExternalAction = {
      id: key,
      integrationId: work.integrationId,
      workId: work.id,
      executionId: this.options.executions(work.id).at(-1)?.id ?? "",
      kind,
      target: {
        provider: work.resource.provider,
        type: work.resource.type,
        id: work.resource.id,
      },
      idempotencyKey: key,
      attributes,
    };
    await publisher.publish(action, AbortSignal.timeout(30000));
  }
}

function hash(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}
