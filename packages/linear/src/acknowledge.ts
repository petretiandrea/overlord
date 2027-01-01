/** What Linear is told in the agent session once a request has been taken. */
import type { IngestionResult } from "@overlord/core/application";
import { allowsExternalWrite, type ExecutionConfig } from "@overlord/core/domain";
import type { LinearAdapter } from "./adapter.js";
import type { AnsweredSession } from "./intake.js";

/** A write needs the credential and its action: without them the Work stays quiet instead of failing. */
export const mayWrite = (kind: "resource.comment" | "session.link", execution: ExecutionConfig) =>
  execution.allowedCredentials.includes("linear.write") && allowsExternalWrite(kind, execution);

type Linear = Pick<LinearAdapter, "executionClient" | "linkExecutionSession">;

/** The outcome of an approval, in the session it was written in. */
export async function answerApproval(
  linear: Linear,
  organizationId: string,
  session: AnsweredSession,
  message: string,
  execution: ExecutionConfig,
) {
  if (!mayWrite("resource.comment", execution)) return;
  const client = await linear.executionClient(organizationId);
  // A thought, not a response: the Work goes on after a decision, and a response would end the session.
  await client.createActivity(session.id, "thought", message).catch(() => {});
}

/** Says whether the request was queued, then links the session to its Work and starts the issue. */
export async function acknowledgeRequest(
  linear: Linear,
  organizationId: string,
  session: AnsweredSession,
  { record, duplicate }: IngestionResult,
  execution: ExecutionConfig,
) {
  if (session.action === "stop") return;
  if (!duplicate && mayWrite("resource.comment", execution)) {
    const client = await linear.executionClient(organizationId);
    const routed = record.status === "routed";
    await client
      .createActivity(
        session.id,
        routed ? "thought" : "error",
        routed
          ? "Request received and queued for execution."
          : record.reason === "Request predates Work closure; send new input to resume"
            ? "Message received before the Work was closed. Send a new message to resume it in the same conversation."
            : "Start not executed: " + record.reason + ". Check Rules in the Overlord console.",
      )
      .catch(() => {});
  }
  if (record.status !== "routed" || !record.workId || !mayWrite("session.link", execution)) return;
  // Safe on duplicate deliveries: failed metadata updates retry without appending input again.
  await linear.linkExecutionSession(session.id, organizationId, record.workId);
  // What Linear asks of an agent that starts: the issue is in progress and the agent is its delegate.
  // Best effort and repeatable; a session that only continues an existing Work changes nothing.
  if (session.action !== "created" || duplicate) return;
  try {
    await (await linear.executionClient(organizationId)).startWork(session.issueId);
  } catch (error) {
    console.error("Linear issue start skipped:", String(error));
  }
}
