import type { ExternalActionPublisher } from "@overlord/core/application";
import type { Work } from "@overlord/core/domain";
import type {
  HttpExtension,
  OutboundIntegrations,
  Provider,
  ProviderDescriptor,
  ProviderHost,
  ProviderStatus,
} from "@overlord/provider";
import express from "express";
import { z } from "zod";
import type { OrchestrationSettings } from "../config/orchestration-config.js";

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
