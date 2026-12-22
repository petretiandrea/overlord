/**
 * Feedback signals on a pull request (ADR 0021, design v3 section 11): who may start work and how a signal
 * becomes a correction Task. Pure: webhooks, storage and wiring sit on top.
 */
import { applyPlanOperations, type Task, type TaskPlan } from "./tasks.js";

export type SignalKind = "review" | "review_comment" | "comment" | "ci_failure";

export interface FeedbackSignal {
  repository: string;
  pullRequest: number;
  kind: SignalKind;
  sender: { login: string; type: string; association?: string };
  text: string;
  /** Provider delivery id; the same delivery never creates two Tasks. */
  delivery: string;
  at: string;
}

export interface TrustPolicy {
  /** Logins allowed to start work (case-insensitive). When empty, repository membership decides. */
  owners: readonly string[];
}

const MEMBERS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

/**
 * Only the owner and CI start work; anyone else is untrusted context. With owners configured the list is
 * strict. With none, a sender counts as trusted only if GitHub says they own, belong to or collaborate on the
 * repository, so a stranger commenting on a public repository cannot steer an agent.
 */
export function isTrustedSender(signal: FeedbackSignal, policy: TrustPolicy): boolean {
  if (signal.kind === "ci_failure") return true;
  if (signal.sender.type === "Bot") return false;
  const login = signal.sender.login.toLowerCase();
  if (policy.owners.length) return policy.owners.some((owner) => owner.toLowerCase() === login);
  return MEMBERS.has(String(signal.sender.association ?? "").toUpperCase());
}

export const FEEDBACK_DEFAULTS = { coalesceMs: 2 * 60 * 1000, maxCorrections: 3 } as const;

export type CorrectionResult =
  | { action: "created" | "coalesced"; plan: TaskPlan; taskId: string }
  | { action: "cap_reached"; plan: TaskPlan; reason: string };

const marker = (signal: Pick<FeedbackSignal, "repository" | "pullRequest">) =>
  `pr:${signal.repository.toLowerCase()}#${signal.pullRequest}`;

const isCorrection = (task: Task) => task.kind === "correction";

/**
 * A trusted signal becomes one correction Task in the plan. Signals for the same PR arriving while an
 * earlier correction Task has not started and was touched within the window go into that Task. The number
 * of correction Tasks per Work is capped; at the cap nothing is created and the Work needs attention.
 */
export function planCorrection(
  plan: TaskPlan,
  signal: FeedbackSignal,
  options: { now: string; newId: () => string; coalesceMs?: number; maxCorrections?: number },
): CorrectionResult {
  const coalesceMs = options.coalesceMs ?? FEEDBACK_DEFAULTS.coalesceMs;
  const maxCorrections = options.maxCorrections ?? FEEDBACK_DEFAULTS.maxCorrections;
  const tag = marker(signal);
  const seen = `<${signal.delivery}>`;
  const entry = `[${signal.kind}] ${signal.sender.login}: ${signal.text} ${seen}`;
  // Redelivery of the same event never creates or grows a Task twice.
  const already = plan.tasks.find((task) => isCorrection(task) && task.notes.includes(seen));
  if (already) return { action: "coalesced", taskId: already.id, plan };
  const open = plan.tasks.find(
    (task) =>
      isCorrection(task) &&
      (task.status === "pending" || task.status === "ready") &&
      task.notes.startsWith(tag) &&
      Date.parse(options.now) - Date.parse(task.updatedAt) <= coalesceMs,
  );
  if (open)
    return {
      action: "coalesced",
      taskId: open.id,
      plan: applyPlanOperations(
        plan,
        plan.revision,
        [{ op: "update_task", id: open.id, notes: `${open.notes}\n${entry}`.slice(0, 4000) }],
        options.now,
      ),
    };
  const used = plan.tasks.filter(isCorrection).length;
  if (used >= maxCorrections)
    return {
      action: "cap_reached",
      plan,
      reason: `Feedback correction limit reached (${used} of ${maxCorrections})`,
    };
  const id = options.newId();
  const title =
    signal.kind === "ci_failure"
      ? `Fix failing CI on ${signal.repository}#${signal.pullRequest}`
      : `Address feedback on ${signal.repository}#${signal.pullRequest}`;
  return {
    action: "created",
    taskId: id,
    plan: applyPlanOperations(
      plan,
      plan.revision,
      [
        {
          op: "add_task",
          id,
          title,
          kind: "correction",
          notes: `${tag}\n${entry}`.slice(0, 4000),
        },
      ],
      options.now,
    ),
  };
}
