import type { ExternalActionPublisher } from "@overlord/core/application";
import type { PullRequestStores } from "./pr-follow.js";
import type { ExecutionConfig, Work } from "@overlord/core/domain";
import type { SqliteTaskRepository } from "@overlord/core/adapters/sqlite-tasks";
import type { ApprovalRequest } from "./approval-commands.js";
import type { Ingest } from "./channel-events.js";
import type { HttpExtension } from "./server.js";
import type { UnifiedWorkService } from "./unified-work.js";
import type { OrchestrationSettings } from "./orchestration-config.js";

export type OutboundIntegrations = OrchestrationSettings["outboundIntegrations"];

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
  stores: PullRequestStores;
  /** Task plans: feedback on a PR becomes correction Tasks there. */
  plans: Pick<SqliteTaskRepository, "getPlan" | "savePlan">;
  /** Correction Tasks a Work may get from feedback, from its Profile. */
  maxCorrections?(work: Work): number | undefined;
  /** Records an approval written as a command in a tracker or chat (`/approve`, `/reject`). */
  approvals?: (request: ApprovalRequest) => Promise<{ message: string }>;
  /** Operator secrets live in the controller environment; never in config, DB or agents. */
  secret(name: string): string | undefined;
  /** Publishers by id; the outbox delivers external actions through them. */
  publishers: Map<string, ExternalActionPublisher>;
}

/**
 * One external system. A provider may offer any of: inbound events (webhooks, OAuth), outbound
 * publishers (comments, PRs). The core never names a provider: registering one is the only
 * place that knows it exists.
 */
export interface Provider {
  readonly id: string;
  /** Outbound side: register publishers (synchronously, before the scheduler starts). */
  publishers?(host: ProviderHost): void | Promise<void>;
  /** Publishers of the configured `outboundIntegrations` this provider serves, by integration id. */
  outbound?(
    host: ProviderHost,
    integrations: OutboundIntegrations,
  ): [string, ExternalActionPublisher][];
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
    if (this.providers.has(provider.id))
      throw new Error(`Provider ${provider.id} already registered`);
    this.providers.set(provider.id, provider);
    return this;
  }
  ids(): string[] {
    return [...this.providers.keys()];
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
      for (const [id, publisher] of provider.outbound?.(host, integrations) ?? []) {
        this.configured.set(id, host.publishers.get(id));
        host.publishers.set(id, publisher);
      }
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
