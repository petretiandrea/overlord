/** What happens to a Linear delivery: its organization is connected, translated, handed over and answered. */
import { ScopedCredentials } from "@overlord/core/domain";
import type { ProviderHost } from "@overlord/provider";
import { acknowledgeRequest, answerApproval, mayWrite } from "./acknowledge.js";
import type { LinearAdapter, LinearIntake } from "./adapter.js";
import { LinearExecutionPublisher } from "./execution-publisher.js";
import { linearIntegrationId, translateLinear } from "./intake.js";
import type { LinearStore } from "./store.js";

export type LinearHost = Pick<
  ProviderHost,
  "work" | "execution" | "register" | "publishers" | "approvals"
>;

export function createLinearIntake(host: LinearHost, store: LinearStore): LinearIntake {
  /** Registers the organization's integration and its publisher; safe to repeat. */
  const connect = async (
    organizationId: string,
    linear?: Pick<LinearAdapter, "executionClient">,
  ) => {
    const id = linearIntegrationId(organizationId);
    await host.register({
      id,
      provider: "linear",
      eventTypes: [
        "work.requested",
        "input.received",
        "work.cancel.requested",
        "work.close.requested",
      ],
      createWorkOn: ["work.requested"],
      // A Linear request is answered where it was made (the agent session, or a comment).
      answerInPlace: mayWrite("resource.comment", host.execution()),
    });
    if (linear && !host.publishers.has(id))
      host.publishers.set(
        id,
        new LinearExecutionPublisher(organizationId, store, () => {
          new ScopedCredentials().authorize("linear.write", host.execution());
          return linear.executionClient(organizationId);
        }),
      );
  };
  return {
    installed: connect,
    async cancel(organizationId, issueId) {
      host.work().cancelResource(linearIntegrationId(organizationId), {
        provider: "linear",
        type: "issue",
        id: issueId,
      });
    },
    async ingest(payload, deliveryId, linear) {
      const { organizationId } = payload as { organizationId?: unknown };
      if (
        typeof organizationId !== "string" ||
        !linear.installedOrganizations().includes(organizationId)
      )
        return;
      await connect(organizationId, linear);
      const request = await translateLinear(
        payload,
        deliveryId,
        organizationId,
        linear,
        !!host.approvals,
      );
      if (!request) return;
      const { session } = request;
      if (session) linear.bindExecutionSession(session.id, organizationId, session.issueId);
      if (request.kind === "approval") {
        const { message } = await host.approvals!(request.request);
        await answerApproval(linear, organizationId, request.session, message, host.execution());
        return;
      }
      const result = await host.work().ingest(request.event, request.raw);
      if (session)
        await acknowledgeRequest(linear, organizationId, session, result, host.execution());
    },
  };
}
