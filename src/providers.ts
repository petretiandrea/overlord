import type { ExternalActionPublisher } from "@overlord/core/application";
import type { ExecutionConfig } from "@overlord/core/domain";
import type { SqliteExecutionRepository } from "@overlord/core/adapters/sqlite-executions";
import type { CreateWork } from "./channels.js";
import type { HttpExtension } from "./server.js";
import type { UnifiedWorkService } from "./unified-work.js";

/**
 * What the controller offers to a provider. Everything is lazy: a provider is built before the
 * Work service exists and must only call these from request handlers.
 */
export interface ProviderHost {
  /** Active execution policy (re-read on every call so edits apply without restart). */
  execution(): ExecutionConfig;
  /** Starts a Work (a new conversation) from an external event. */
  createWork: CreateWork;
  /** The Work service, for providers that map their own events onto Work (e.g. Linear). */
  work(): UnifiedWorkService;
  /** Adds a turn to an existing Work. */
  followUp(workId: string, prompt: string, key: string): Promise<unknown>;
  repository: SqliteExecutionRepository;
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
