import { randomUUID } from "node:crypto";
import type { OutboxRecord, ScheduledExecution, Work } from "@overlord/core/domain";
import type { TestStores } from "./sqlite.js";

const AT = "2026-01-01T00:00:00.000Z";

/**
 * Adds `count` closed Works as finished ones are left behind: a closed session and, for each, three executions
 * with 4 KB of output and a delivered action. `template` is a Work the engine accepted, copied for its route.
 */
export function seedClosedWorks(stores: TestStores, template: Work, count: number): void {
  stores.uow.transaction(() => {
    for (let index = 0; index < count; index++) {
      const id = randomUUID();
      stores.works.insertWork({
        ...template,
        id,
        resource: { ...template.resource, id },
        status: index % 2 ? "completed" : "canceled",
        closedAt: AT,
      });
      stores.sessions.insertSession({
        id: randomUUID(),
        workId: id,
        runtime: template.route.agent.runtime,
        handle: null,
        status: "closed",
      });
      for (let attempt = 1; attempt <= 3; attempt++)
        stores.executions.insertExecution(finished(id, attempt));
      stores.outbox.saveOutbox(delivered(template, id));
    }
  });
}

function finished(workId: string, attempt: number): ScheduledExecution {
  return {
    id: randomUUID(),
    workId,
    sessionId: workId,
    status: "succeeded",
    attempt,
    inputWatermark: attempt,
    lease: null,
    createdAt: AT,
    availableAt: 0,
    finishedAt: AT,
    environmentInstanceId: null,
    output: "x".repeat(4096),
    error: null,
    failureClass: null,
    cancelRequested: false,
    continuity: null,
    decision: null,
    usage: { inputTokens: 1000, outputTokens: 100, durationMs: 60000 },
  };
}

function delivered(template: Work, workId: string): OutboxRecord {
  const id = randomUUID();
  return {
    action: {
      id,
      integrationId: template.integrationId,
      workId,
      executionId: workId,
      kind: "resource.comment",
      target: { provider: "manual", type: "request", id: workId },
      idempotencyKey: id,
      attributes: {},
    },
    status: "succeeded",
    attempt: 1,
    availableAt: 0,
    lease: null,
    error: null,
  };
}
