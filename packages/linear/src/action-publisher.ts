import type { DeliveryVerification, ExternalActionPublisher } from "@overlord/core/application";
import { ExecutionFailure, type ExternalAction } from "@overlord/core/domain";

export interface IssueCommentClient {
  findIssueComment(id: string): Promise<{ issueId: string; body: string } | null>;
  createIssueCommentWithId(id: string, issueId: string, body: string): Promise<void>;
}

/** Outbound only. Stable server-side UUID makes retries safe after lost responses. */
export class LinearCommentPublisher implements ExternalActionPublisher {
  readonly deliveryGuarantee = "idempotent" as const;
  constructor(private readonly client: IssueCommentClient) {}
  supports(kind: string) {
    return kind === "resource.comment";
  }
  async verify(action: ExternalAction): Promise<DeliveryVerification> {
    if (!this.supports(action.kind) || typeof action.attributes.body !== "string")
      return { state: "unknown" };
    const existing = await this.client.findIssueComment(action.id);
    if (!existing) return { state: "absent" };
    return existing.issueId === action.target.id && existing.body === action.attributes.body
      ? { state: "delivered", receipt: { externalId: action.id } }
      : { state: "unknown" };
  }
  async publish(action: ExternalAction, signal: AbortSignal): Promise<{ externalId: string }> {
    signal.throwIfAborted();
    if (
      !this.supports(action.kind) ||
      action.target.provider !== "linear" ||
      action.target.type !== "issue" ||
      !/^[0-9a-f-]{36}$/i.test(action.id)
    )
      throw new ExecutionFailure("unsupported_capability", "Linear action/identity unsupported");
    const body = action.attributes.body;
    if (typeof body !== "string")
      throw new ExecutionFailure("policy_denied", "Comment body required");
    const verify = (existing: { issueId: string; body: string }) => {
      if (existing.issueId !== action.target.id || existing.body !== body)
        throw new ExecutionFailure("policy_denied", "Comment idempotency identity conflict");
    };
    const existing = await this.client.findIssueComment(action.id);
    if (existing) {
      verify(existing);
      return { externalId: action.id };
    }
    signal.throwIfAborted();
    try {
      await this.client.createIssueCommentWithId(action.id, action.target.id, body);
    } catch {
      // Includes a successful write followed by transport loss or a concurrent duplicate create.
      const committed = await this.client.findIssueComment(action.id);
      if (!committed)
        throw new ExecutionFailure("infrastructure", "Linear comment delivery unavailable", true);
      verify(committed);
    }
    return { externalId: action.id };
  }
}
