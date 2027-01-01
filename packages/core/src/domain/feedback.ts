/**
 * Feedback signals on a pull request (ADR 0021, design v3 section 11): who may start work and how a signal
 * becomes a correction Task. Pure: webhooks, storage and wiring sit on top.
 */
import { recomputeReadiness, type Task, type TaskPlan } from "./tasks.js";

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

/** Longest text of one signal: a whole review comment, or a failed check with the end of its log. */
export const SIGNAL_TEXT_LIMIT = 8000;
/** Notes of a signal Task, and what its prompt keeps of them: room for a few signals coalesced together. */
export const SIGNAL_NOTES_LIMIT = 24000;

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

/** A signal from someone who may not start work: kept on the Work for the owner to read, never given to agents. */
export interface UntrustedSignal {
  delivery: string;
  repository: string;
  pullRequest: number;
  kind: SignalKind;
  login: string;
  text: string;
  at: string;
}

export const MAX_UNTRUSTED_SIGNALS = 20;

/** The newest signals, each delivery once. */
export function addUntrustedSignal(
  signals: readonly UntrustedSignal[],
  signal: FeedbackSignal,
): UntrustedSignal[] {
  if (signals.some((entry) => entry.delivery === signal.delivery)) return [...signals];
  const { delivery, repository, pullRequest, kind, text, at } = signal;
  return [
    ...signals,
    { delivery, repository, pullRequest, kind, login: signal.sender.login, text, at },
  ].slice(-MAX_UNTRUSTED_SIGNALS);
}

export type CorrectionResult =
  | { action: "created" | "reopened" | "coalesced"; plan: TaskPlan; taskId: string }
  | { action: "cap_reached"; plan: TaskPlan; reason: string };

const marker = (signal: Pick<FeedbackSignal, "repository" | "pullRequest">) =>
  `pr:${signal.repository.toLowerCase()}#${signal.pullRequest}`;

const roundsOf = (task: Task) => task.corrections ?? (task.kind === "correction" ? 1 : 0);

/** Keeps the newest entry whole when the notes outgrow their limit. */
const append = (notes: string, entry: string, limit = 4000) =>
  notes
    ? `${notes.slice(0, Math.max(0, limit - 1 - entry.length))}\n${entry}`
    : entry.slice(0, limit);

/** The one finished Task that changed every one of these files, or undefined when that is not clear. */
function ownerOf(plan: TaskPlan, files: readonly string[]): Task | undefined {
  if (!files.length) return undefined;
  const touching = plan.tasks.filter((task) => files.some((file) => task.files?.includes(file)));
  const [only] = touching;
  return touching.length === 1 &&
    only.status === "done" &&
    files.every((file) => only.files!.includes(file))
    ? only
    : undefined;
}

/**
 * A trusted signal reopens the Task that owns the failing files, or else becomes one correction Task. Signals
 * for the same PR arriving while such a Task has not started and was touched within the window go into it. The
 * correction rounds of a Work are capped; at the cap nothing changes and the Work needs attention.
 *
 * This is not a plan edit: the revision stays, so an approved plan stays approved.
 */
export function planCorrection(
  plan: TaskPlan,
  signal: FeedbackSignal,
  options: {
    now: string;
    newId: () => string;
    coalesceMs?: number;
    maxCorrections?: number;
    /** `owner/name:path` of the files a failing check points at. */
    files?: readonly string[];
  },
): CorrectionResult {
  const { now } = options;
  const coalesceMs = options.coalesceMs ?? FEEDBACK_DEFAULTS.coalesceMs;
  const maxCorrections = options.maxCorrections ?? FEEDBACK_DEFAULTS.maxCorrections;
  const tag = marker(signal);
  const seen = `<${signal.delivery}>`;
  const entry = `[${signal.kind}] ${signal.sender.login}: ${signal.text} ${seen}`;
  // Redelivery of the same event never creates or grows a Task twice.
  const already = plan.tasks.find((task) => task.notes.includes(seen));
  if (already) return { action: "coalesced", taskId: already.id, plan };
  const replace = (next: Task): TaskPlan => ({
    ...plan,
    tasks: plan.tasks.map((task) => (task.id === next.id ? next : task)),
  });
  const open = plan.tasks.find(
    (task) =>
      task.signal?.pullRequest === tag &&
      (task.status === "pending" || task.status === "ready") &&
      Date.parse(now) - Date.parse(task.updatedAt) <= coalesceMs,
  );
  if (open)
    return {
      action: "coalesced",
      taskId: open.id,
      plan: replace({
        ...open,
        notes: append(open.notes, entry, SIGNAL_NOTES_LIMIT),
        signal: { ...open.signal!, revision: open.signal!.revision + 1 },
        updatedAt: now,
      }),
    };
  const used = plan.tasks.reduce((sum, task) => sum + roundsOf(task), 0);
  if (used >= maxCorrections)
    return {
      action: "cap_reached",
      plan,
      reason: `Feedback correction limit reached (${used} of ${maxCorrections})`,
    };
  const owner = signal.kind === "ci_failure" ? ownerOf(plan, options.files ?? []) : undefined;
  if (owner)
    return {
      action: "reopened",
      taskId: owner.id,
      plan: replace({
        ...owner,
        status: "ready",
        attempts: 0,
        corrections: roundsOf(owner) + 1,
        notes: append(owner.notes, entry, SIGNAL_NOTES_LIMIT),
        // Approvals are kept per revision, so a new round must not reuse the last one's.
        signal: { pullRequest: tag, since: now, revision: (roundsOf(owner) + 1) * 1000 },
        updatedAt: now,
      }),
    };
  const id = options.newId();
  const title =
    signal.kind === "ci_failure"
      ? `Fix failing CI on ${signal.repository}#${signal.pullRequest}`
      : `Address feedback on ${signal.repository}#${signal.pullRequest}`;
  const task: Task = {
    id,
    workId: plan.workId,
    title,
    status: "pending",
    dependsOn: [],
    notes: append("", entry, SIGNAL_NOTES_LIMIT),
    requirementIds: [],
    kind: "correction",
    corrections: 1,
    signal: { pullRequest: tag, since: now, revision: 1 },
    attempts: 0,
    flags: [],
    createdAt: now,
    updatedAt: now,
  };
  return {
    action: "created",
    taskId: id,
    plan: { ...plan, tasks: recomputeReadiness([...plan.tasks, task], now) },
  };
}

/**
 * The pull request is merged or closed: a signal Task that has not started has nothing left to push. A correction
 * Task is skipped; a planned Task that was reopened goes back to done.
 */
export function dropSignalTasks(
  plan: TaskPlan,
  pullRequest: Pick<FeedbackSignal, "repository" | "pullRequest">,
  now: string,
): TaskPlan {
  const tag = marker(pullRequest);
  const waiting = (task: Task) =>
    task.signal?.pullRequest === tag && (task.status === "pending" || task.status === "ready");
  if (!plan.tasks.some(waiting)) return plan;
  const tasks = plan.tasks.map((task): Task => {
    if (!waiting(task)) return task;
    const next: Task = {
      ...task,
      status: task.kind === "correction" ? "skipped" : "done",
      updatedAt: now,
    };
    delete next.signal;
    return next;
  });
  return { ...plan, tasks: recomputeReadiness(tasks, now) };
}

const VERIFY_FLAG = "verify:";

/** The repositories (`owner/name`) a Task was created to get verification passing again in. */
export const repositoriesToVerify = (task: Pick<Task, "flags">): string[] =>
  task.flags
    .filter((flag) => flag.startsWith(VERIFY_FLAG))
    .map((flag) => flag.slice(VERIFY_FLAG.length));

/**
 * Verification failed on the Work's branch after `mergedTaskId` was integrated: one correction Task repairs it.
 * A correction of this kind that has not finished takes the failure too, so parallel merges do not multiply them.
 * The rounds share the cap of the feedback corrections. Like them this is not a plan edit: the revision stays.
 */
export function planVerificationCorrection(
  plan: TaskPlan,
  failure: { mergedTaskId: string; repository: string; report: string },
  options: { now: string; newId: () => string; maxCorrections?: number },
): CorrectionResult {
  const { now } = options;
  const maxCorrections = options.maxCorrections ?? FEEDBACK_DEFAULTS.maxCorrections;
  const repository = failure.repository.toLowerCase();
  const flag = VERIFY_FLAG + repository;
  const open = plan.tasks.find(
    (task) =>
      task.id !== failure.mergedTaskId &&
      repositoriesToVerify(task).length > 0 &&
      (task.status === "pending" || task.status === "ready" || task.status === "running"),
  );
  if (open) {
    const next: Task = {
      ...open,
      flags: open.flags.includes(flag) ? open.flags : [...open.flags, flag],
      notes: append(open.notes, failure.report),
      updatedAt: now,
    };
    return {
      action: "coalesced",
      taskId: open.id,
      plan: { ...plan, tasks: plan.tasks.map((task) => (task.id === open.id ? next : task)) },
    };
  }
  const used = plan.tasks.reduce((sum, task) => sum + roundsOf(task), 0);
  if (used >= maxCorrections)
    return {
      action: "cap_reached",
      plan,
      reason: `correction limit reached (${used} of ${maxCorrections})`,
    };
  const id = options.newId();
  const task: Task = {
    id,
    workId: plan.workId,
    title: `Fix failing verification of the merged ${repository}`,
    status: "pending",
    dependsOn: [],
    notes: append("", failure.report),
    requirementIds: [],
    kind: "correction",
    corrections: 1,
    attempts: 0,
    flags: [flag],
    createdAt: now,
    updatedAt: now,
  };
  return {
    action: "created",
    taskId: id,
    plan: { ...plan, tasks: recomputeReadiness([...plan.tasks, task], now) },
  };
}
