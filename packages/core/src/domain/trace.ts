/** A `phase` is a stretch of an attempt; a `step` or `tool` sits inside one; `publish` follows the run. */
export type TraceSpanKind = "phase" | "step" | "tool" | "publish";
export type TraceSpanStatus = "running" | "ok" | "failed" | "canceled";

/** One timed step of an execution. Times are epoch milliseconds. */
export interface TraceSpan {
  id: string;
  workId: string;
  executionId: string;
  parentId: string | null;
  kind: TraceSpanKind;
  name: string;
  /** Short and already redacted: never prompts or command output. */
  detail?: string;
  status: TraceSpanStatus;
  startedAt: number;
  /** Null while the step is running. */
  endedAt: number | null;
}
