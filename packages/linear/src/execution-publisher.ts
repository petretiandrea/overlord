import { createHash } from "node:crypto";
import { LinearError, LinearErrorType } from "@linear/sdk";
import type { DeliveryVerification, ExternalActionPublisher } from "@overlord/core/application";
import { ExecutionFailure, type ExternalAction } from "@overlord/core/domain";
import type { LinearClient } from "./client.js";
import type { LinearStore } from "./store.js";

/** Linear answered and refused: nothing was written. Anything else may have been. */
const REJECTIONS: readonly (LinearErrorType | undefined)[] = [
  LinearErrorType.Ratelimited,
  LinearErrorType.InvalidInput,
  LinearErrorType.AuthenticationError,
  LinearErrorType.Forbidden,
  LinearErrorType.FeatureNotAccessible,
  LinearErrorType.UsageLimitExceeded,
];
/** An ExecutionFailure is this adapter refusing the action before calling Linear. */
const rejected = (error: unknown) =>
  error instanceof ExecutionFailure ||
  (error instanceof LinearError && REJECTIONS.includes(error.type));

/** OAuth-backed reply adapter. Uncertain writes are looked up on Linear, never blindly replayed. */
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
        | "addSessionExternalUrl"
        | "setSessionPlan"
        | "findIssueComment"
        | "hasAgentActivity"
      >
    >,
  ) {}
  supports(kind: string) {
    return [
      "resource.comment",
      "resource.link",
      "resource.update",
      "session.plan",
      "session.ask",
      "session.status",
    ].includes(kind);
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
    const fingerprint = fingerprintOf(action);
    if (action.kind !== "resource.comment" && action.target.type !== "issue")
      throw new ExecutionFailure("policy_denied", "Linear tool requires issue context");
    const client = await this.client();
    signal.throwIfAborted();
    // A status is ephemeral and sent once: keeping a claim for each would grow the store forever.
    if (action.kind === "session.status") {
      await this.publishSession(action, client);
      return { externalId: action.id };
    }
    const state = this.store.claimExecutionReply(action.id, fingerprint);
    if (state === "delivered") return { externalId: action.id };
    if (state === "uncertain") {
      const found = await this.lookUp(action, client);
      if (found === "unknown")
        throw new ExecutionFailure(
          "policy_denied",
          "Linear reply outcome uncertain; inspect provider before retry",
        );
      if (found === "delivered") {
        this.store.completeExecutionReply(action.id);
        return { externalId: action.id };
      }
      signal.throwIfAborted();
    }
    try {
      await this.send(action, client);
    } catch (error) {
      if (rejected(error)) this.store.releaseExecutionReply(action.id);
      throw error;
    }
    this.store.completeExecutionReply(action.id);
    return { externalId: action.id };
  }

  /** `absent` means a resend cannot duplicate: no claim, or Linear does not have our id. */
  async verify(action: ExternalAction, signal: AbortSignal): Promise<DeliveryVerification> {
    signal.throwIfAborted();
    // A status keeps no claim, so there is nothing to tell it by.
    if (!this.supports(action.kind) || action.kind === "session.status")
      return { state: "unknown" };
    const claim = this.store.executionReply(action.id);
    if (!claim) return { state: "absent" };
    if (claim.fingerprint !== fingerprintOf(action)) return { state: "unknown" };
    const state = claim.delivered ? "delivered" : await this.lookUp(action, await this.client());
    return state === "delivered" ? { state, receipt: { externalId: action.id } } : { state };
  }

  /** Comments and activities are created with our id; other writes leave nothing to search for. */
  private async lookUp(
    action: ExternalAction,
    client: Awaited<ReturnType<LinearExecutionPublisher["client"]>>,
  ): Promise<DeliveryVerification["state"]> {
    if (action.kind !== "resource.comment" && action.kind !== "session.ask") return "unknown";
    const id = action.kind === "session.ask" ? uuidOf(action.id) : action.id;
    if (await client.findIssueComment(id)) return "delivered";
    if (action.target.type === "project-comment") return "absent";
    if (await client.hasAgentActivity(id)) return "delivered";
    // An activity sent before client ids has an id of Linear's own: not finding ours proves nothing.
    const mayBeActivity =
      action.attributes.delivery !== "comment" &&
      this.store.latestExecutionSession(this.organizationId, action.target.id);
    return mayBeActivity && !this.store.executionReply(action.id)?.clientId ? "unknown" : "absent";
  }

  private async send(
    action: ExternalAction,
    client: Awaited<ReturnType<LinearExecutionPublisher["client"]>>,
  ) {
    if (action.kind.startsWith("session.")) {
      await this.publishSession(action, client);
    } else if (action.kind === "resource.link") {
      const { url, title } = action.attributes;
      if (!url || new URL(url).protocol !== "https:" || !title)
        throw new ExecutionFailure("policy_denied", "HTTPS link and title required");
      await client.attachIssueUrl(action.target.id, title, url);
      // Linear shows a pull request linked to the session as the work's result.
      const sessionId = this.store.latestExecutionSession(this.organizationId, action.target.id);
      if (sessionId) await client.addSessionExternalUrl(sessionId, { label: title, url });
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
          { id: action.id },
        );
      else
        await client.createIssueCommentWithId(action.id, action.target.id, action.attributes.body);
    } else throw new ExecutionFailure("unsupported_capability", "Linear resource unsupported");
  }

  /**
   * What the platform tells the person on the session itself: the plan as Linear shows it, a question that makes
   * the session wait for them, and what the agent is doing right now. Without a session (the Work started from a
   * comment) a question is a comment, and the rest has nowhere to go.
   */
  private async publishSession(
    action: ExternalAction,
    client: Awaited<ReturnType<LinearExecutionPublisher["client"]>>,
  ) {
    const sessionId = this.store.latestExecutionSession(this.organizationId, action.target.id);
    const { body = "", steps, options, tool } = action.attributes;
    if (action.kind === "session.plan") {
      if (sessionId) await client.setSessionPlan(sessionId, parseList(steps, "steps"));
    } else if (action.kind === "session.ask") {
      if (sessionId)
        await client.createActivity(sessionId, "elicitation", body, {
          id: uuidOf(action.id),
          select: parseList(options, "options"),
        });
      else await client.createIssueCommentWithId(uuidOf(action.id), action.target.id, body);
    } else if (sessionId) {
      await client.createActivity(sessionId, tool ? "action" : "thought", body, {
        ephemeral: true,
        ...(tool && { action: tool }),
      });
    }
  }
}

function fingerprintOf(action: ExternalAction): string {
  return createHash("sha256")
    .update(
      JSON.stringify({ kind: action.kind, target: action.target, attributes: action.attributes }),
    )
    .digest("hex");
}

/** A comment or activity id has to be a UUID; a platform message keyed by text gets the same one every time. */
function uuidOf(key: string): string {
  const hex = createHash("sha256").update(key).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function parseList<T = never>(text: string | undefined, name: string): T[] {
  try {
    const value: unknown = JSON.parse(text ?? "[]");
    if (Array.isArray(value)) return value as T[];
  } catch {
    // reported below
  }
  throw new ExecutionFailure("policy_denied", `Invalid Linear session ${name}`);
}
