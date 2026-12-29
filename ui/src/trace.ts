import type { ScheduledExecution, TraceSpan, TraceSpanStatus } from "@overlord/core/domain";

export const duration = (ms: number) => {
  if (ms > 0 && ms < 1000) return "<1s";
  const total = Math.round(ms / 1000);
  if (total < 60) return `${total}s`;
  if (total < 3600) return `${Math.floor(total / 60)}m ${total % 60}s`;
  return `${Math.floor(total / 3600)}h ${Math.floor((total % 3600) / 60)}m`;
};

export interface TraceRow {
  id: string;
  name: string;
  detail?: string;
  status: TraceSpanStatus;
  /** Null when only the duration is known, on executions recorded before steps were. */
  start: number | null;
  ms: number;
  error?: string;
  children: TraceRow[];
}
export interface TraceGroup {
  execution: ScheduledExecution;
  title: string;
  status: TraceSpanStatus;
  ms: number;
  rows: TraceRow[];
}
/** Executions that ran at the same time or one right after the other, drawn on one time axis. */
export interface TraceCluster {
  start: number;
  end: number;
  groups: TraceGroup[];
}

/** A pause longer than this starts a new axis: a reply that came a day later would flatten every bar. */
const PAUSE_MS = 60_000;
const PHASES = [
  ["Queued", "queuedMs"],
  ["Environment", "environmentMs"],
  ["Preparation", "prepareMs"],
  ["Agent", "agentMs"],
  ["Finish", "finishMs"],
] as const;

const statusOf = ({ status }: ScheduledExecution): TraceSpanStatus =>
  status === "succeeded"
    ? "ok"
    : status === "canceled"
      ? "canceled"
      : status === "failed" || status === "timed_out"
        ? "failed"
        : "running";

/** How long at least one of the steps was running: parallel calls are not counted twice. */
function covered(rows: readonly TraceRow[]): number {
  let total = 0;
  let until = 0;
  for (const { start, ms } of rows) {
    if (start === null) continue;
    total += Math.max(0, start + ms - Math.max(start, until));
    until = Math.max(until, start + ms);
  }
  return total;
}

function rowsOf(spans: readonly TraceSpan[], now: number): TraceRow[] {
  const rows = new Map(
    spans.map((span) => [
      span.id,
      {
        id: span.id,
        name: span.name,
        detail: span.detail,
        status: span.status,
        start: span.startedAt,
        ms: Math.max(0, (span.endedAt ?? now) - span.startedAt),
        children: [] as TraceRow[],
      },
    ]),
  );
  const top: TraceRow[] = [];
  for (const span of [...spans].sort((a, b) => a.startedAt - b.startedAt)) {
    const row = rows.get(span.id)!;
    const parent = span.parentId ? rows.get(span.parentId) : undefined;
    (parent ? parent.children : top).push(row);
  }
  for (const phase of top) {
    if (phase.name !== "Agent" || !phase.children.length) continue;
    const other = phase.ms - covered(phase.children);
    if (other >= 1000)
      phase.children.push({
        id: `${phase.id}:other`,
        name: "Model and other time",
        status: phase.status,
        start: null,
        ms: other,
        children: [],
      });
  }
  return top;
}

/** The trace of a Work: one group per execution that got as far as running. */
export function buildTrace(
  executions: readonly ScheduledExecution[],
  spans: readonly TraceSpan[],
  taskTitles: ReadonlyMap<string, string>,
  now: number,
): TraceCluster[] {
  const timed: { group: TraceGroup; start: number; end: number }[] = [];
  for (const execution of executions) {
    const own = spans.filter((span) => span.executionId === execution.id);
    let rows = rowsOf(own, now);
    if (!rows.length)
      rows = PHASES.flatMap(([name, key]) => {
        const ms = execution.timings?.[key];
        return ms === undefined
          ? []
          : [{ id: `${execution.id}:${key}`, name, status: "ok", start: null, ms, children: [] }];
      });
    if (!rows.length) continue;
    const status = statusOf(execution);
    if (execution.error && status === "failed") {
      // The run's error belongs to a step of the run, not to a delivery that failed after it.
      const failed = [...rows]
        .reverse()
        .find((row) => row.status === "failed" && !row.name.startsWith("Publish:"));
      if (failed) failed.error = execution.error;
    }
    const start = own.length
      ? Math.min(...own.map((span) => span.startedAt))
      : Date.parse(execution.createdAt);
    const end = own.length
      ? Math.max(...own.map((span) => span.endedAt ?? now))
      : start + rows.reduce((total, row) => total + row.ms, 0);
    const task = execution.taskId
      ? (taskTitles.get(execution.taskId) ?? execution.taskId)
      : undefined;
    timed.push({
      start,
      end,
      group: {
        execution,
        title: [
          task ?? `Turn ${execution.inputWatermark}`,
          execution.attempt > 1 ? `attempt ${execution.attempt}` : "",
        ]
          .filter(Boolean)
          .join(" · "),
        status,
        ms: end - start,
        rows,
      },
    });
  }
  const clusters: TraceCluster[] = [];
  for (const { group, start, end } of timed.sort((a, b) => a.start - b.start)) {
    const last = clusters.at(-1);
    if (last && start - last.end <= PAUSE_MS) {
      last.end = Math.max(last.end, end);
      last.groups.push(group);
    } else clusters.push({ start, end, groups: [group] });
  }
  return clusters;
}

/** The time each Task's executions took so far, all attempts together. */
export function taskDurations(executions: readonly ScheduledExecution[]): Map<string, string> {
  const totals = new Map<string, number>();
  for (const { taskId, createdAt, finishedAt } of executions)
    if (taskId && finishedAt)
      totals.set(
        taskId,
        (totals.get(taskId) ?? 0) + Date.parse(finishedAt) - Date.parse(createdAt),
      );
  return new Map([...totals].map(([id, ms]) => [id, duration(ms)]));
}
