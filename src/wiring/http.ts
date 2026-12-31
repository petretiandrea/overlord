import type { ExecutionScheduler } from "@overlord/core/application";
import type { GitHubAppAuth } from "@overlord/github";
import { automationHttp } from "../automation-http.js";
import type { BackendCatalog } from "../backend-catalog.js";
import { knowledgeHttp, type KnowledgeStore } from "../knowledge.js";
import { oidcFromEnv } from "../oidc.js";
import type { createOrchestrationIntegration } from "../orchestration.js";
import { profilesHttp } from "../profiles-http.js";
import type { ProviderHost } from "@overlord/provider";
import { providersHttp, type ProviderRegistry } from "../providers.js";
import { registryHttp } from "../registry-http.js";
import type { repositoryTools } from "../repository-tools.js";
import { routingHttp } from "../routing-http.js";
import { runtimeHttp } from "../runtime-http.js";
import { builtinRuntimes, type createRuntimes } from "../runtimes.js";
import type { HttpExtension } from "@overlord/provider";
import { createOverlordServer } from "../server.js";
import { settingsHttp } from "../settings-http.js";
import { spawnCheckHttp } from "../spawn-check.js";
import { stepDecisionsHttp } from "../step-decisions.js";
import type { UnifiedWorkService } from "../unified-work.js";
import { workCommandsHttp } from "../work-commands-http.js";
import type { WorkCommands } from "../work-commands.js";
import { workPlanHttp, type PlanViewOptions } from "../work-plan-http.js";
import type { Settings } from "./settings.js";
import type { Storage } from "./storage.js";

type Route = HttpExtension;

function portFrom(name: string, value: string): number {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`Invalid ${name}`);
  return port;
}

/** The console and API server over the composed services; the caller starts listening. */
export async function createHttp(options: {
  storage: Storage;
  settings: Settings;
  /** The Work API, mounted first. */
  workRoute: Route;
  work: UnifiedWorkService;
  commands: WorkCommands;
  planView: PlanViewOptions;
  scheduler: ExecutionScheduler;
  catalog: BackendCatalog;
  orchestration: ReturnType<typeof createOrchestrationIntegration>;
  tools: ReturnType<typeof repositoryTools>;
  runtimes: ReturnType<typeof createRuntimes>;
  githubAuth: GitHubAppAuth;
  knowledge: KnowledgeStore;
  providers: ProviderRegistry;
  providerHost: ProviderHost;
}) {
  const { storage, settings, scheduler, catalog, runtimes, providers, providerHost } = options;
  const { stores, profiles, registry, approvals } = storage;
  const { configuration, agents } = settings;
  const providerRoutes = await providers.httpExtensions(providerHost);
  const executionPort = process.env.OVERLORD_EXECUTION_PORT
    ? portFrom("OVERLORD_EXECUTION_PORT", process.env.OVERLORD_EXECUTION_PORT)
    : undefined;
  const oidc = oidcFromEnv(process.env);
  const app = createOverlordServer(
    {
      apiToken: process.env.OVERLORD_API_TOKEN ?? "",
      ...(oidc ? { oidc } : {}),
      ...(executionPort === undefined ? {} : { executionPort }),
    },
    [
      options.workRoute,
      { protectedRouter: workCommandsHttp(options.commands), close: async () => {} },
      {
        protectedRouter: stepDecisionsHttp(options.commands, stores.works, approvals),
        close: async () => {},
      },
      { protectedRouter: workPlanHttp(options.planView), close: async () => {} },
      { protectedRouter: profilesHttp(profiles), close: async () => {} },
      {
        protectedRouter: registryHttp(registry, builtinRuntimes, {
          profiles: () => profiles.listProfiles(),
        }),
        close: async () => {},
      },
      {
        protectedRouter: routingHttp(configuration, stores, scheduler, catalog),
        health: () => ({
          queued: stores.executions.countExecutionsByStatus("queued"),
          provisioning: stores.executions.countExecutionsByStatus("provisioning"),
          running: stores.executions.countExecutionsByStatus("running"),
          unroutable: stores.inbox.countUnroutableEvents(),
        }),
        close: async () => {},
      },
      options.orchestration,
      options.tools,
      runtimeHttp(runtimes, (runtime) => {
        const heldBy = runtimes.leases.find((lease) => lease.runtime === runtime)?.status().heldBy;
        return heldBy ? (stores.executions.getExecution(heldBy)?.workId ?? null) : null;
      }),
      spawnCheckHttp({
        backends: catalog,
        environment: (id) =>
          configuration.current().environments.find((entry) => entry.id === id) ?? null,
        agents: () =>
          agents().map((agent) => ({
            id: agent.id,
            name: agent.name ?? agent.id,
            enabled: agent.enabled !== false,
            provider: agent.runtime,
          })),
        execution: () => configuration.current().execution,
        runtimes: builtinRuntimes,
        loggedIn: async (runtime) => (await runtimes.instance(runtime)?.login.ready()) ?? false,
        githubConfigured: () => options.githubAuth.status().configured,
      }),
      knowledgeHttp(options.knowledge),
      providersHttp(providers),
      {
        ...automationHttp(configuration, () => providers.statuses(providerHost)),
      },
      settingsHttp(configuration, {
        busy: () =>
          scheduler.activeJobs() +
          stores.executions.listExecutionsByStatus(["queued", "provisioning", "running"]).length,
        restart: () => process.exit(0),
      }),
      ...providerRoutes,
    ],
  );
  const port = portFrom("PORT", process.env.PORT ?? "3000");
  const host = process.env.HOST ?? "127.0.0.1";
  return { ...app, host, port, executionPort };
}
