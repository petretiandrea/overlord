import { createHash, randomUUID } from "node:crypto";
import { parseAgentEvent, parseProjectCommentMention, type LinearIntake } from "@overlord/linear";
import type { ExternalActionPublisher } from "@overlord/core/application";
import { LinearExecutionPublisher, type LinearStore } from "@overlord/linear";
import { ScopedCredentials, type TriggerEvent } from "@overlord/core/domain";
import type { UnifiedWorkService } from "./unified-work.js";

export function createLinearIntake(
  work: UnifiedWorkService,
  store: LinearStore,
  publishers: Map<string, ExternalActionPublisher>,
): LinearIntake {
  const integrationFor = (organizationId: string) => "linear:" + organizationId;
  return {
    async installed(organizationId) {
      for (let attempt = 0; attempt < 3; attempt++) {
        const config = await work.configuration.load();
        const integrationId = integrationFor(organizationId);
        if (config.integrations.some((entry) => entry.id === integrationId)) return;
        if (!work.configuration.updateRouting)
          throw new Error("Integration registration unavailable");
        try {
          await work.configuration.updateRouting(
            (next) =>
              next.integrations.push({
                id: integrationId,
                provider: "linear",
                eventTypes: ["work.requested", "input.received", "work.cancel.requested"],
                createWorkOn: ["work.requested"],
              }),
            config.revision,
          );
          return;
        } catch (error) {
          if (attempt === 2) throw error;
        }
      }
    },
    async cancel(organizationId, issueId) {
      work.cancelResource(integrationFor(organizationId), issueId);
    },
    async ingest(payload, deliveryId, adapter) {
      const source = payload as Record<string, unknown>;
      const organizationId = typeof source.organizationId === "string" ? source.organizationId : "";
      if (!organizationId || !adapter.installedOrganizations().includes(organizationId)) return;
      let config = await work.configuration.load();
      const integrationId = integrationFor(organizationId);
      if (!config.integrations.some((entry) => entry.id === integrationId)) {
        if (!work.configuration.updateRouting)
          throw new Error("Integration registration unavailable");
        config = await work.configuration.updateRouting(
          (next) =>
            next.integrations.push({
              id: integrationId,
              provider: "linear",
              eventTypes: ["work.requested", "input.received", "work.cancel.requested"],
              createWorkOn: ["work.requested"],
            }),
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
      if (mention)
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
        config.execution.allowedCredentials.includes("linear.write") &&
        !result.duplicate
      ) {
        const client = await adapter.executionClient(organizationId);
        await client
          .createActivity(
            agentEvent.sessionId,
            result.record.status === "routed" ? "thought" : "error",
            result.record.status === "routed"
              ? "Richiesta ricevuta e accodata per esecuzione."
              : result.record.reason === "Request predates Work closure; send new input to resume"
                ? "Messaggio ricevuto prima della chiusura del lavoro. Invia nuovo messaggio per riprenderlo nella stessa conversazione."
                : "Avvio non eseguito: " +
                  result.record.reason +
                  ". Controlla Regole nella console Overlord.",
          )
          .catch(() => {});
      }
      if (
        agentEvent &&
        agentEvent.action !== "stop" &&
        result.record.status === "routed" &&
        result.record.workId &&
        config.execution.allowedCredentials.includes("linear.write")
      ) {
        // Safe on duplicate deliveries: failed metadata updates retry without appending input again.
        await adapter.linkExecutionSession(
          agentEvent.sessionId,
          organizationId,
          result.record.workId,
        );
      }
    },
  };
}
