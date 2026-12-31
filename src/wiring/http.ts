import type { ExecutionScheduler } from "@overlord/core/application";
import type { StepGate } from "@overlord/core/application";
import type { GitHubAppAuth } from "@overlord/github";
import { automationHttp } from "../http/automation.js";
import type { BackendCatalog } from "../backend-catalog.js";
import { knowledgeHttp } from "../http/knowledge.js";
import { monitoringHttp, type MonitoringDeps } from "../http/monitoring.js";
import type { KnowledgeStore } from "../knowledge.js";
import { oidcFromEnv } from "../http/oidc.js";
import type { createOrchestrationIntegration } from "../orchestration.js";
import { profilesHttp } from "../http/profiles.js";
import type { ProviderHost } from "@overlord/provider";
import { providersHttp, type ProviderRegistry } from "../providers/registry.js";
import { registryHttp } from "../http/registry.js";
import { sourceErrorStatus } from "../skill-sources.js";
import type { repositoryTools } from "../repository-tools.js";
import { routingHttp } from "../http/routing.js";
import { runtimeHttp } from "../http/runtime.js";
import { builtinRuntimes, type createRuntimes } from "../runtimes.js";
import type { HttpExtension } from "@overlord/provider";
import { createOverlordServer } from "../http/server.js";
import { settingsHttp } from "../http/settings.js";
import { spawnCheckHttp } from "../spawn-check.js";
import { stepDecisionsHttp } from "../http/step-decisions.js";
import type { UnifiedWorkService } from "../work/service.js";
import { workCommandsHttp } from "../http/work.js";
import type { WorkCommands } from "../work/commands.js";
import { workPlanHttp, type PlanViewOptions } from "../http/work-plan.js";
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
  gate: StepGate;
  scheduler: ExecutionScheduler;
  catalog: BackendCatalog;
  orchestration: ReturnType<typeof createOrchestrationIntegration>;
  tools: ReturnType<typeof repositoryTools>;
  runtimes: ReturnType<typeof createRuntimes>;
  githubAuth: GitHubAppAuth;
  knowledge: KnowledgeStore;
  providers: ProviderRegistry;
  providerHost: ProviderHost;
  reconciliation: MonitoringDeps["reconciliation"];
}) {
  const { storage, settings, scheduler, catalog, runtimes, providers, providerHost } = options;
  const { stores, profiles, registry } = storage;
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
      monitoringHttp({
        stores,
        scheduler,
        reconciliation: options.reconciliation,
        backends: () =>
          catalog.list().map(({ key }) => ({
            key,
            problems: catalog.readinessOf(key).filter((check) => check.status === "problem").length,
          })),
        logins: () =>
          Promise.all(
            [
              ...new Set(
                agents()
                  .filter((agent) => agent.enabled !== false)
                  .map((agent) => agent.runtime),
              ),
            ].map(async (runtime) => ({
              runtime,
              // A login that cannot be read is as good as missing.
              ready: await Promise.resolve(runtimes.instance(runtime)?.login.ready()).then(
                Boolean,
                () => false,
              ),
            })),
          ),
        tokens: [process.env.OVERLORD_API_TOKEN, process.env.OVERLORD_METRICS_TOKEN],
      }),
      options.workRoute,
      { protectedRouter: workCommandsHttp(options.commands), close: async () => {} },
      {
        protectedRouter: stepDecisionsHttp(options.gate, stores.works),
        close: async () => {},
      },
      { protectedRouter: workPlanHttp(options.planView), close: async () => {} },
      { protectedRouter: profilesHttp(profiles), close: async () => {} },
      {
        protectedRouter: registryHttp(registry, builtinRuntimes, {
          profiles: () => profiles.listProfiles(),
        }),
        errorStatus: sourceErrorStatus,
        close: async () => {},
      },
      {
        protectedRouter: routingHttp(configuration, stores, scheduler, catalog),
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
