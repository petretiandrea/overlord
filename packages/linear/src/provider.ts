import { join } from "node:path";
import { z } from "zod";
import type { ExternalActionPublisher } from "@overlord/core/application";
import { ExecutionFailure, ScopedCredentials, type Work } from "@overlord/core/domain";
import type {
  OutboundIntegrations,
  Provider,
  ProviderHost,
  ProviderStatus,
  WorkIntegration,
} from "@overlord/provider";
import { LinearCommentPublisher } from "./action-publisher.js";
import { LinearClient } from "./client.js";
import { LinearExecutionPublisher } from "./execution-publisher.js";
import { createLinearIntake } from "./intake.js";
import { createManagedLinearIntegration } from "./managed.js";
import type { LinearStore } from "./store.js";

/** Linear: managed OAuth app, intake of issue events, comment publishers. */
export class LinearProvider implements Provider {
  readonly id = "linear";
  readonly descriptor = {
    name: "Linear",
    requestTag: "user-request",
    intakeChoicesPath: "/linear/trigger-catalog",
  };
  readonly config = {
    outbound: z.strictObject({
      id: z.string().min(1),
      provider: z.literal("linear"),
      tokenEnv: z.string().regex(/^[A-Z][A-Z0-9_]+$/),
    }),
  };
  status(_host: ProviderHost): ProviderStatus {
    const organizations = this.store.installedOrganizations().length;
    return {
      id: "linear",
      label: "Linear",
      configured: !!this.managed && organizations > 0,
      checks: [
        { name: "Linear App configured", ok: !!this.managed, hint: "See Connections." },
        { name: "Organizations connected", ok: organizations > 0 },
      ],
      endpoints: [
        { label: "Webhook", path: "/linear/webhook" },
        { label: "OAuth callback", path: "/linear/callback" },
      ],
      activity: [],
    };
  }
  private managed?: Awaited<ReturnType<typeof createManagedLinearIntegration>>;
  constructor(
    private readonly dataDir: string,
    private readonly store: LinearStore,
  ) {}
  /** Execution-time access (tools, MCP); available once `http` has run. */
  get integration() {
    if (!this.managed) throw new Error("Linear provider not started");
    return this.managed;
  }
  work(host: ProviderHost): WorkIntegration {
    const organization = (work: Work) => work.integrationId.slice("linear:".length);
    const authorize = () => new ScopedCredentials().authorize("linear.read", host.execution());
    return {
      owns: (work) =>
        work.resource.provider === "linear" && work.integrationId.startsWith("linear:"),
      writeCredential: "linear.write",
      mcp: {
        instructions:
          "Linear: the official Linear MCP is already authenticated through the Overlord App for the source organization. Start by reading the source issue and its comments, resolve team/project from real provider data, inspect whether a write already succeeded before repeating it, and report the exact error if a tool fails. Attach confirmed PR URLs to the issue.",
        available: () => host.execution().allowedCredentials.includes("linear.read"),
        forward: (work, init) => {
          authorize();
          const readOnly =
            !host.execution().allowedCredentials.includes("linear.write") ||
            !host.execution().allowedActions.includes("linear.mcp");
          return this.integration.executionMcpRequest(organization(work), init, readOnly);
        },
      },
      sourceLink: async (work) => {
        if (work.resource.type !== "issue") return null;
        authorize();
        const client = await this.integration.executionClient(organization(work));
        const issue = await client.getIssue(work.resource.id);
        return { reference: issue.identifier, url: issue.url };
      },
    };
  }
  outbound(host: ProviderHost, integrations: OutboundIntegrations) {
    const publishers: [string, ExternalActionPublisher][] = [];
    for (const entry of integrations) {
      const integration = this.config.outbound.parse(entry);
      const client = () => {
        new ScopedCredentials().authorize("linear.write", host.execution());
        const token = host.secret(integration.tokenEnv);
        if (!token)
          throw new ExecutionFailure("policy_denied", "Linear outbound credential unavailable");
        return new LinearClient(token);
      };
      publishers.push([
        integration.id,
        new LinearCommentPublisher({
          findIssueComment: (id) => client().findIssueComment(id),
          createIssueCommentWithId: (id, issueId, body) =>
            client().createIssueCommentWithId(id, issueId, body),
        }),
      ]);
    }
    return publishers;
  }
  async http(host: ProviderHost) {
    const intake = createLinearIntake(host.work(), this.store, host.publishers, host.approvals);
    this.managed = await createManagedLinearIntegration(
      join(this.dataDir, "state.db"),
      this.dataDir,
      intake,
    );
    for (const organizationId of this.store.installedOrganizations()) {
      await intake.installed(organizationId);
      host.publishers.set(
        "linear:" + organizationId,
        new LinearExecutionPublisher(organizationId, this.store, () => {
          new ScopedCredentials().authorize("linear.write", host.execution());
          return this.managed!.executionClient(organizationId);
        }),
      );
    }
    return this.managed;
  }
}
