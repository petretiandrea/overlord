import type { TraceSpan, TraceSpanKind, TraceSpanStatus } from "../domain/trace.js";
import type { FailureLogger } from "./failure-log.js";
import type { TraceRepository } from "./persistence.js";

export interface SpanStart {
  workId: string;
  executionId: string;
  kind: TraceSpanKind;
  name: string;
  /** Given when a later event has to find the span again; otherwise a new one. */
  id?: string;
  parentId?: string | null;
  detail?: string;
  startedAt?: number;
}

/**
 * Records the steps of executions. A trace only observes: a write that fails is logged and the
 * work goes on.
 */
export class Tracer {
  constructor(
    private readonly store: TraceRepository | undefined,
    private readonly clock: () => number,
    private readonly newId: () => string,
    private readonly failures: FailureLogger,
  ) {}

  start(input: SpanStart): TraceSpan {
    const { id, parentId, startedAt, ...rest } = input;
    const span: TraceSpan = {
      ...rest,
      id: id ?? this.newId(),
      parentId: parentId ?? null,
      status: "running",
      startedAt: startedAt ?? this.clock(),
      endedAt: null,
    };
    this.safely(span, (store) => store.saveSpan(span));
    return span;
  }

  end(span: TraceSpan, status: TraceSpanStatus = "ok", detail?: string): void {
    span.status = status;
    span.endedAt = this.clock();
    if (detail) span.detail = detail;
    this.safely(span, (store) => store.saveSpan(span));
  }

  /** Adds to what a step says while it goes on. */
  note(span: TraceSpan, detail: string): void {
    span.detail = detail;
    this.safely(span, (store) => store.saveSpan(span));
  }

  /** Closes what an execution left open: the step that failed, or that a lost run never ended. */
  endOpen(executionId: string, status: TraceSpanStatus): void {
    this.safely({ executionId }, (store) => {
      for (const span of store.listExecutionSpans(executionId))
        if (span.status === "running") store.saveSpan({ ...span, status, endedAt: this.clock() });
    });
  }

  /** Forgets an execution's steps, for a try that turned out not to be an attempt. */
  discard(executionId: string): void {
    this.safely({ executionId }, (store) => store.deleteExecutionSpans(executionId));
  }

  private safely(
    ids: { executionId: string; workId?: string },
    write: (store: TraceRepository) => void,
  ): void {
    if (!this.store) return;
    try {
      write(this.store);
    } catch (error) {
      this.failures.failure(
        "record trace",
        { executionId: ids.executionId, ...(ids.workId && { workId: ids.workId }) },
        error,
      );
    }
  }
}
