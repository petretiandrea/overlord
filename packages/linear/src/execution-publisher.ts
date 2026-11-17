import { createHash } from "node:crypto";
import type { ExternalActionPublisher } from "@overlord/core/application";
import { ExecutionFailure, type ExternalAction } from "@overlord/core/domain";
import type { LinearClient } from "./client.js";
import type { LinearStore } from "./store.js";

/** OAuth-backed reply adapter. Uncertain AgentSession writes require review, never blind replay. */
export class LinearExecutionPublisher implements ExternalActionPublisher {
  readonly deliveryGuarantee = "guarded" as const;
  constructor(
    private readonly organizationId: string,
    private readonly store: LinearStore,
    private readonly client: () => Promise<
      Pick<
        LinearClient,
        | "createActivity"
        | "createIssueCommentWithId"
        | "createProjectComment"
        | "updateWorkIssue"
        | "attachIssueUrl"
      >
    >,
  ) {}
  supports(kind: string) {
    return ["resource.comment", "resource.link", "resource.update"].includes(kind);
  }
  async publish(action: ExternalAction, signal: AbortSignal) {
    signal.throwIfAborted();
    if (
      !this.supports(action.kind) ||
      action.target.provider !== "linear" ||
      (action.kind === "resource.comment" && typeof action.attributes.body !== "string")
    )
      throw new ExecutionFailure("unsupported_capability", "Linear reply target unsupported");
    if (
      !["issue", "project-comment"].includes(action.target.type) ||
      !action.target.id ||
      (action.target.type === "project-comment" && !/^[^:]+:[^:]+$/.test(action.target.id))
    )
      throw new ExecutionFailure("policy_denied", "Invalid Linear resource identity");
    const fingerprint = createHash("sha256")
      .update(
        JSON.stringify({ kind: action.kind, target: action.target, attributes: action.attributes }),
      )
      .digest("hex");
    if (action.kind !== "resource.comment" && action.target.type !== "issue")
      throw new ExecutionFailure("policy_denied", "Linear tool requires issue context");
    const client = await this.client();
    signal.throwIfAborted();
    const state = this.store.claimExecutionReply(action.id, fingerprint);
    if (state === "delivered") return { externalId: action.id };
    if (state === "uncertain")
      throw new ExecutionFailure(
        "policy_denied",
        "Linear reply outcome uncertain; inspect provider before retry",
      );
    if (action.kind === "resource.link") {
      const { url, title } = action.attributes;
      if (!url || new URL(url).protocol !== "https:" || !title)
        throw new ExecutionFailure("policy_denied", "HTTPS link and title required");
      await client.attachIssueUrl(action.target.id, title, url);
    } else if (action.kind === "resource.update") {
      const { title, description, stateId } = action.attributes;
      if (title === undefined && description === undefined && stateId === undefined)
        throw new ExecutionFailure("policy_denied", "Linear issue changes required");
      await client.updateWorkIssue(action.target.id, {
        ...(title !== undefined ? { title } : {}),
        ...(description !== undefined ? { description } : {}),
        ...(stateId !== undefined ? { stateId } : {}),
      });
    } else if (action.target.type === "project-comment") {
      const [projectId, threadId, extra] = action.target.id.split(":");
      if (!projectId || !threadId || extra)
        throw new ExecutionFailure("policy_denied", "Invalid Linear project thread identity");
      await client.createProjectComment(projectId, threadId, action.attributes.body, action.id);
    } else if (action.target.type === "issue") {
      const sessionId = this.store.latestExecutionSession(this.organizationId, action.target.id);
      if (sessionId && action.attributes.delivery !== "comment")
        await client.createActivity(
          sessionId,
          action.attributes.severity === "error"
            ? "error"
            : action.attributes.delivery === "progress"
              ? "thought"
              : "response",
          action.attributes.body,
        );
      else
        await client.createIssueCommentWithId(action.id, action.target.id, action.attributes.body);
    } else throw new ExecutionFailure("unsupported_capability", "Linear resource unsupported");
    this.store.completeExecutionReply(action.id);
    return { externalId: action.id };
  }
}
