import { createHash, randomUUID } from "node:crypto";
import {
  parseAgentEvent,
  parseIssueStateChange,
  parseProjectCommentMention,
  type LinearIntake,
} from "@overlord/linear";
import type { ExternalActionPublisher } from "@overlord/core/application";
import { LinearExecutionPublisher, type LinearStore } from "@overlord/linear";
import {
  ScopedCredentials,
  allowsExternalWrite,
  type Integration,
  type TriggerEvent,
} from "@overlord/core/domain";
import type { ProviderWork } from "@overlord/provider";
import type { ApprovalRequest } from "@overlord/provider";
import { parseApprovalCommand } from "./approval-commands.js";

/** Every event type a Linear integration handles; the first install and later upgrades register them all. */
const LINEAR_EVENT_TYPES = [
  "work.requested",
  "input.received",
  "work.cancel.requested",
  "work.close.requested",
] as const;
const upToDate = (integration: Integration) =>
  LINEAR_EVENT_TYPES.every((type) => integration.eventTypes.includes(type));

export function createLinearIntake(
  work: ProviderWork,
  store: LinearStore,
  publishers: Map<string, ExternalActionPublisher>,
  /** Records an approval written in a Linear session; absent means such messages are ordinary input. */
  approve?: (request: ApprovalRequest) => Promise<{ message: string }>,
): LinearIntake {
  const integrationFor = (organizationId: string) => "linear:" + organizationId;
  /**
   * Adds the Linear integration, or completes one registered before it declared how it answers. A Linear request is
   * answered where it was made (the agent session, or a comment), so Works from it comment back by default; an
   * explicit `answerInPlace: false` in the configuration is left alone.
   */
  const registerIntegration = (
    integrations: Integration[],
    integrationId: string,
    answerInPlace: boolean,
  ) => {
    const existing = integrations.find((entry) => entry.id === integrationId);
    if (existing) {
      existing.answerInPlace ??= answerInPlace;
      // An integration registered by an older release learns the event types added since.
      const missing = LINEAR_EVENT_TYPES.filter((type) => !existing.eventTypes.includes(type));
      if (missing.length) existing.eventTypes = [...existing.eventTypes, ...missing];
    } else
      integrations.push({
        id: integrationId,
        provider: "linear",
        eventTypes: [...LINEAR_EVENT_TYPES],
        createWorkOn: ["work.requested"],
        answerInPlace,
      });
  };
  /** A write needs the credential and its action: without them the Work stays quiet instead of failing. */
  const canWrite = (
    kind: "resource.comment" | "session.link",
    execution: { allowedCredentials: readonly string[]; allowedActions: readonly string[] },
  ) =>
    execution.allowedCredentials.includes("linear.write") && allowsExternalWrite(kind, execution);
  return {
    async installed(organizationId) {
      for (let attempt = 0; attempt < 3; attempt++) {
        const config = await work.configuration.load();
        const integrationId = integrationFor(organizationId);
        const registered = config.integrations.find((entry) => entry.id === integrationId);
        if (registered && registered.answerInPlace !== undefined && upToDate(registered)) return;
        if (!work.configuration.updateRouting)
          throw new Error("Integration registration unavailable");
        try {
          await work.configuration.updateRouting(
            (next) =>
              registerIntegration(
                next.integrations,
                integrationId,
                canWrite("resource.comment", next.execution),
              ),
            config.revision,
          );
          return;
        } catch (error) {
          if (attempt === 2) throw error;
        }
      }
    },
    async cancel(organizationId, issueId) {
      work.cancelResource(integrationFor(organizationId), {
        provider: "linear",
        type: "issue",
        id: issueId,
      });
    },
    async ingest(payload, deliveryId, adapter) {
      const source = payload as Record<string, unknown>;
      const organizationId = typeof source.organizationId === "string" ? source.organizationId : "";
      if (!organizationId || !adapter.installedOrganizations().includes(organizationId)) return;
      let config = await work.configuration.load();
      const integrationId = integrationFor(organizationId);
      const registered = config.integrations.find((entry) => entry.id === integrationId);
      if (registered?.answerInPlace === undefined || !upToDate(registered)) {
        if (!work.configuration.updateRouting)
          throw new Error("Integration registration unavailable");
        config = await work.configuration.updateRouting(
          (next) =>
            registerIntegration(
              next.integrations,
              integrationId,
              canWrite("resource.comment", next.execution),
            ),
          config.revision,
        );
      }
      if (!publishers.has(integrationId))
        publishers.set(
          integrationId,
          new LinearExecutionPublisher(organizationId, store, () => {
            new ScopedCredentials().authorize("linear.write", config.execution);
            return adapter.executionClient(organizationId);
          }),
        );
      const raw = JSON.stringify(payload);
      const payloadRef = `sha256:${createHash("sha256").update(raw).digest("hex")}`;
      const now = new Date().toISOString();
      const base = {
        schemaVersion: 1 as const,
        id: randomUUID(),
        integrationId,
        provider: "linear",
        providerEventId: deliveryId || payloadRef,
        actor: { id: "unknown" },
        occurredAt:
          typeof source.webhookTimestamp === "number"
            ? new Date(source.webhookTimestamp).toISOString()
            : now,
        receivedAt: now,
        payloadRef,
      };
      const mention = parseProjectCommentMention(payload);
      let event: TriggerEvent;
      const agentEvent = parseAgentEvent(payload);
      const stateChange = parseIssueStateChange(payload);
      if (stateChange)
        // Done in Linear completes the Work, Canceled cancels it; only a Work Overlord already has is touched.
        event = {
          ...base,
          eventType:
            stateChange.stateType === "completed"
              ? "work.close.requested"
              : "work.cancel.requested",
          resource: { provider: "linear", type: "issue", id: stateChange.issueId },
          context: { organization: organizationId, trigger: "linear.issue-state" },
          input: "",
          intent: stateChange.stateType === "completed" ? "close" : "cancel",
        };
      else if (mention)
        event = {
          ...base,
          eventType: "work.requested",
          resource: {
            provider: "linear",
            type: "project-comment",
            id: `${mention.projectId}:${mention.threadId}`,
            display: "Commento di progetto Linear",
          },
          context: {
            organization: organizationId,
            project: mention.projectId,
            trigger: "linear.project-comment",
          },
          input: mention.body,
        };
      else if (agentEvent) {
        const known =
          agentEvent.issueId ?? adapter.knownIssue(agentEvent.sessionId, organizationId);
        const session =
          agentEvent.action === "stop" && known
            ? null
            : await adapter.executionSession(agentEvent.sessionId, organizationId);
        const issueId = known ?? session?.issue?.id;
        if (!issueId) throw new Error("Linear session missing stable issue identity");
        adapter.bindExecutionSession(agentEvent.sessionId, organizationId, issueId);
        const command =
          agentEvent.action === "prompted" && approve
            ? parseApprovalCommand(agentEvent.prompt ?? "")
            : null;
        if (command) {
          // An approval is never input for the agent: it is decided here and answered in the same session.
          const actor = (source.actor ?? {}) as { id?: unknown };
          const answer = await approve!({
            integrationId,
            resource: { provider: "linear", type: "issue", id: issueId },
            ...(typeof actor.id === "string" && { actorId: actor.id }),
            command,
          });
          if (canWrite("resource.comment", config.execution))
            await (
              await adapter.executionClient(organizationId)
            )
              // A thought, not a response: the Work goes on after a decision, and a response would end the session.
              .createActivity(agentEvent.sessionId, "thought", answer.message)
              .catch(() => {});
          return;
        }
        // A new session also gets what surrounds the issue (parent, sub-issues, documents, links).
        // Bounded to a few seconds: Linear expects an acknowledgement within ten.
        const surrounding =
          agentEvent.action === "created"
            ? await Promise.race([
                adapter
                  .executionClient(organizationId)
                  .then((client) => client.getIssueContext(issueId)),
                new Promise<string>((resolve) => setTimeout(() => resolve(""), 4000)),
              ]).catch(() => "")
            : "";
        event = {
          ...base,
          eventType:
            agentEvent.action === "created"
              ? "work.requested"
              : agentEvent.action === "stop"
                ? "work.cancel.requested"
                : "input.received",
          resource: {
            provider: "linear",
            type: "issue",
            id: issueId,
            ...(session?.issue?.identifier ? { display: session.issue.identifier } : {}),
            ...(session?.issue?.title ? { title: session.issue.title } : {}),
          },
          context: {
            organization: organizationId,
            trigger: "linear.issue",
            ...((session?.issue?.project?.id ?? agentEvent.projectId)
              ? { project: session?.issue?.project?.id ?? agentEvent.projectId! }
              : {}),
            ...((session?.issue?.team.id ?? agentEvent.teamId)
              ? { team: session?.issue?.team.id ?? agentEvent.teamId! }
              : {}),
          },
          input:
            (agentEvent.prompt ?? session?.issue?.description ?? session?.issue?.title ?? "") +
            (surrounding ? "\n\n" + surrounding : ""),
          intent: agentEvent.action === "stop" ? "cancel" : "reopen",
        };
      } else return;
      const result = await work.ingest(event, raw);
      if (
        agentEvent &&
        agentEvent.action !== "stop" &&
        canWrite("resource.comment", config.execution) &&
        !result.duplicate
      ) {
        const client = await adapter.executionClient(organizationId);
        await client
          .createActivity(
            agentEvent.sessionId,
            result.record.status === "routed" ? "thought" : "error",
            result.record.status === "routed"
              ? "Request received and queued for execution."
              : result.record.reason === "Request predates Work closure; send new input to resume"
                ? "Message received before the Work was closed. Send a new message to resume it in the same conversation."
                : "Start not executed: " +
                  result.record.reason +
                  ". Check Rules in the Overlord console.",
          )
          .catch(() => {});
      }
      if (
        agentEvent &&
        agentEvent.action !== "stop" &&
        result.record.status === "routed" &&
        result.record.workId &&
        canWrite("session.link", config.execution)
      ) {
        // Safe on duplicate deliveries: failed metadata updates retry without appending input again.
        await adapter.linkExecutionSession(
          agentEvent.sessionId,
          organizationId,
          result.record.workId,
        );
        // What Linear asks of an agent that starts: the issue is in progress and the agent is its delegate.
        // Best effort and repeatable; a session that only continues an existing Work changes nothing.
        const startedIssue = adapter.knownIssue(agentEvent.sessionId, organizationId);
        if (agentEvent.action === "created" && !result.duplicate && startedIssue)
          try {
            await (await adapter.executionClient(organizationId)).startWork(startedIssue);
          } catch (error) {
            console.error("Linear issue start skipped:", String(error));
          }
      }
    },
  };
}
