import type { ExternalActionPublisher } from "@overlord/core/application";
import type { PullRequestStores, SignalIntake } from "./pr-follow.js";
import type { AutonomyMode, ExecutionConfig, Work } from "@overlord/core/domain";
import type { SqliteTaskRepository } from "@overlord/core/adapters/sqlite-tasks";
import type { ApprovalRequest } from "./approval-commands.js";
import type { Ingest } from "./channel-events.js";
import type { HttpExtension } from "./server.js";
import express from "express";
import { z } from "zod";
import type { UnifiedWorkService } from "./unified-work.js";
import type { OrchestrationSettings } from "./orchestration-config.js";

export type OutboundIntegrations = OrchestrationSettings["outboundIntegrations"];
export type OutboundIntegration = OutboundIntegrations[number];

/** How the console presents a provider. Data only: it is served as is by `GET /providers`. */
export interface ProviderDescriptor {
  name: string;
  /** Tag around the user's own words in an input that also carries context read from the service. */
  requestTag?: string;
  /** Present when the provider is an entry channel, configured in `execution.channels.<id>`. */
  channel?: {
    title: string;
    /** What the ids in `allowedUsers` are, e.g. "Allowed Slack user IDs". */
    usersLabel: string;
    /** Where the reply lands, e.g. "thread". */
    replyWhere: string;
    /** The integration as an Intake rule offers it. */
    ruleLabel: string;
    /** True when `allowedRepositories` applies. */
    repositories?: boolean;
  };
  /** Teams and projects an Intake rule can match, for integrations `<id>` and `<id>:<organization>`. */
  intakeChoicesPath?: string;
}

/** The item a Work comes from, to reference it in what the Work publishes. */
export interface SourceLink {
  reference: string;
  url: string;
}

/** An MCP server relayed to the agent. Its credentials stay in the controller. */
export interface ProviderMcp {
  /** Trusted instructions given to the agent when the server is connected. */
  instructions: string;
  available(work: Work): boolean;
  forward(work: Work, init: RequestInit): Promise<Response>;
}

/** What a provider gives the Works that come from it. */
export interface WorkIntegration {
  owns(work: Work): boolean;
  /** Credential the policy must allow before anything is written back to the service. */
  writeCredential?: string;
  mcp?: ProviderMcp;
  sourceLink?(work: Work): Promise<SourceLink | null>;
}

/**
 * What the controller offers to a provider. Everything is lazy: a provider is built before the
 * Work service exists and must only call these from request handlers.
 */
/** What an administrator needs to see to wire a provider: secrets, endpoints, recent activity. */
export interface ProviderStatus {
  id: string;
  label: string;
  /** True when everything required to receive or send is present. */
  configured: boolean;
  /** Secret/credential presence only: values are never exposed. */
  checks: { name: string; ok: boolean; hint?: string }[];
  /** Paths to register in the external service (prefix with the public URL). */
  endpoints: { label: string; path: string }[];
  /** Per source/schedule, most recent activity. */
  activity: { id: string; at?: string; result?: string }[];
}
export interface ProviderHost {
  /** Active execution policy (re-read on every call so edits apply without restart). */
  execution(): ExecutionConfig;
  /** Routes an external request: it starts a Work, or continues the one of its resource. */
  ingest: Ingest;
  /** The Work service, for providers that map their own events onto Work (e.g. Linear). */
  work(): UnifiedWorkService;
  /** Adds a turn to an existing Work. */
  followUp(workId: string, prompt: string, key: string): Promise<unknown>;
  /** A pull request signal of a Work, through intake. */
  signal: SignalIntake;
  stores: PullRequestStores;
  /** Task plans: feedback on a PR becomes correction Tasks there. */
  plans: Pick<SqliteTaskRepository, "getPlan" | "savePlan">;
  /** Correction Tasks a Work may get from feedback, from its Profile. */
  maxCorrections?(work: Work): number | undefined;
  /** How the Work's Team runs the `feedback` step. */
  feedbackMode?(work: Work): AutonomyMode | undefined;
  /** Records an approval written as a command in a tracker or chat (`/approve`, `/reject`). */
  approvals?: (request: ApprovalRequest) => Promise<{ message: string }>;
  /** Operator secrets live in the controller environment; never in config, DB or agents. */
  secret(name: string): string | undefined;
  /** Publishers by id; the outbox delivers external actions through them. */
  publishers: Map<string, ExternalActionPublisher>;
}

/**
 * One external system. A provider may offer any of: inbound events (webhooks, OAuth), outbound
 * publishers (comments, PRs), what its Works can use (tools over MCP, a source link), a config
 * schema and a console descriptor. Core and work tools never name a provider (ADR 0033).
 */
export interface Provider {
  readonly id: string;
  readonly descriptor?: ProviderDescriptor;
  /** Schemas of the settings this provider owns. */
  readonly config?: {
    /** An `outboundIntegrations` entry of this provider, `id` and `provider` included. */
    outbound?: z.ZodType<OutboundIntegration>;
  };
  /** Asked at every use, so it follows the policy in force. */
  work?(host: ProviderHost): WorkIntegration;
  /** Outbound side: register publishers (synchronously, before the scheduler starts). */
  publishers?(host: ProviderHost): void | Promise<void>;
  /** Publishers of the configured `outboundIntegrations` this provider serves, by integration id. */
  outbound?(
    host: ProviderHost,
    integrations: OutboundIntegrations,
  ): [string, ExternalActionPublisher][];
  /** True when events on the pull requests of a Work come back to it, so no agent has to watch them. */
  followsPullRequests?(host: ProviderHost): boolean;
  /** Read-only snapshot for the administration console. */
  status?(host: ProviderHost): ProviderStatus;
  /** Background work (timers). Returns the function that stops it. */
  start?(host: ProviderHost): (() => void) | void;
  /** Inbound side: HTTP routes. Returning undefined means "not configured". */
  http?(
    host: ProviderHost,
  ):
    | HttpExtension
    | HttpExtension[]
    | undefined
    | Promise<HttpExtension | HttpExtension[] | undefined>;
}

export class ProviderRegistry {
  private readonly providers = new Map<string, Provider>();
  /** Configured publishers now registered, each with the one it took the place of. */
  private readonly configured = new Map<string, ExternalActionPublisher | undefined>();
  register(provider: Provider): this {
    // The id names the provider's MCP server in the agent's configuration.
    if (!/^[a-z][a-z0-9_-]*$/.test(provider.id) || provider.id === "playwright")
      throw new Error(`Invalid provider id ${provider.id}`);
    if (this.providers.has(provider.id))
      throw new Error(`Provider ${provider.id} already registered`);
    this.providers.set(provider.id, provider);
    return this;
  }
  ids(): string[] {
    return [...this.providers.keys()];
  }
  descriptors(): (ProviderDescriptor & { id: string })[] {
    return [...this.providers.values()].flatMap(({ id, descriptor }) =>
      descriptor ? [{ id, ...descriptor }] : [],
    );
  }
  /** What the provider the Work comes from gives it, if any. */
  private integration(host: ProviderHost, work: Work) {
    for (const provider of this.providers.values()) {
      const found = provider.work?.(host);
      if (found?.owns(work))
        return { id: provider.id, name: provider.descriptor?.name ?? provider.id, found };
    }
    return undefined;
  }
  /** The MCP server the Work's agent may use now. */
  mcp(host: ProviderHost, work: Work) {
    const owner = this.integration(host, work);
    const mcp = owner?.found.mcp;
    if (!owner || !mcp?.available(work)) return undefined;
    return {
      name: owner.id,
      label: owner.name,
      instructions: mcp.instructions,
      forward: (init: RequestInit) => mcp.forward(work, init),
    };
  }
  async sourceLink(host: ProviderHost, work: Work) {
    const owner = this.integration(host, work);
    const link = await owner?.found.sourceLink?.(work);
    return link ? { ...link, provider: owner!.name } : null;
  }
  mayWriteBack(host: ProviderHost, work: Work): boolean {
    const credential = this.integration(host, work)?.found.writeCredential;
    return !credential || host.execution().allowedCredentials.includes(credential);
  }
  /** Refuses settings no registered provider accepts: on every save and at startup. */
  checkSettings(settings: OrchestrationSettings): void {
    const issues: z.core.$ZodIssue[] = [];
    const invalid = (path: PropertyKey[], message: string) =>
      issues.push({ code: "custom", path, message, input: undefined });
    settings.outboundIntegrations.forEach((entry, index) => {
      const path = ["outboundIntegrations", index];
      const schema = this.providers.get(entry.provider)?.config?.outbound;
      if (!schema) invalid(path, `No outbound provider "${entry.provider}"`);
      else
        for (const issue of schema.safeParse(entry).error?.issues ?? [])
          invalid([...path, ...issue.path], issue.message);
    });
    for (const id of Object.keys(settings.execution.channels ?? {}))
      if (!this.providers.get(id)?.descriptor?.channel)
        invalid(["execution", "channels", id], `No channel "${id}"`);
    if (issues.length) throw new z.ZodError(issues);
  }
  async registerPublishers(host: ProviderHost): Promise<void> {
    for (const provider of this.providers.values()) await provider.publishers?.(host);
  }
  /** Replaces the configured publishers with those of `integrations`; a removed one stops at once. */
  applyOutbound(host: ProviderHost, integrations: OutboundIntegrations): void {
    for (const [id, previous] of this.configured)
      if (previous) host.publishers.set(id, previous);
      else host.publishers.delete(id);
    this.configured.clear();
    for (const provider of this.providers.values())
      for (const [id, publisher] of provider.outbound?.(
        host,
        integrations.filter((entry) => entry.provider === provider.id),
      ) ?? []) {
        this.configured.set(id, host.publishers.get(id));
        host.publishers.set(id, publisher);
      }
  }
  followsPullRequests(host: ProviderHost): boolean {
    return [...this.providers.values()].some((provider) => provider.followsPullRequests?.(host));
  }
  statuses(host: ProviderHost): ProviderStatus[] {
    return [...this.providers.values()].flatMap((provider) => provider.status?.(host) ?? []);
  }
  /** Starts every provider's background work; call the result to stop it all. */
  start(host: ProviderHost): () => void {
    const stops = [...this.providers.values()].flatMap((provider) => provider.start?.(host) ?? []);
    return () => stops.forEach((stop) => stop());
  }
  async httpExtensions(host: ProviderHost): Promise<HttpExtension[]> {
    const extensions: HttpExtension[] = [];
    for (const provider of this.providers.values()) {
      const found = await provider.http?.(host);
      if (found) extensions.push(...(Array.isArray(found) ? found : [found]));
    }
    return extensions;
  }
}

/** The registered providers as the console presents them. */
export function providersHttp(registry: ProviderRegistry) {
  const protectedRouter = express.Router();
  protectedRouter.get("/providers", (_req, res) => res.json({ providers: registry.descriptors() }));
  return { protectedRouter, close: async () => {} };
}
