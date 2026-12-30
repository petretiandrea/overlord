import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import {
  ExecutionScheduler,
  WorkReconciler,
  type ExternalActionPublisher,
} from "@overlord/core/application";
import { GitHubAppAuth } from "@overlord/github";
import {
  githubProvider,
  LinearProvider,
  scheduleProvider,
  slackProvider,
  webhookProvider,
} from "./builtin-providers.js";
import { KnowledgeStore } from "./knowledge.js";
import { acquireControllerLock } from "./controller-lock.js";
import { createEngineLoop } from "./engine-loop.js";
import { createOrchestrationIntegration } from "./orchestration.js";
import { githubPermissionPolicy } from "./permission-policy.js";
import { ProviderRegistry } from "./providers.js";
import { builtinRuntimes, createRuntimes } from "./runtimes.js";
import { githubToolchainDetector } from "./toolchain.js";
import { drainForShutdown, shutdownDrainMs } from "./shutdown.js";
import { UnifiedWorkService, unifiedWorkHttp } from "./unified-work.js";
import { describePlan } from "./work-plan-http.js";
import { WorkCommands } from "./work-commands.js";
import { createPlanView } from "./wiring/approvals.js";
import { guardComputeSettings, prebuildImages, wireCompute } from "./wiring/compute.js";
import { schedulerOptions } from "./wiring/execution.js";
import { createHttp } from "./wiring/http.js";
import { connectProviders, createProviderHost } from "./wiring/providers.js";
import { openSettings } from "./wiring/settings.js";
import { openStorage } from "./wiring/storage.js";
import { startSupervision } from "./wiring/supervision.js";
import { wireTools } from "./wiring/tools.js";

const dataDir = resolve(process.env.OVERLORD_DATA_DIR ?? ".overlord");
await mkdir(dataDir, { recursive: true, mode: 0o700 });
const drainMs = shutdownDrainMs(process.env.OVERLORD_SHUTDOWN_DRAIN_SECONDS);
// Before anything opens the data: a previous controller may still be finishing its Works.
const controllerLock = await acquireControllerLock(dataDir);

const runtimes = createRuntimes(builtinRuntimes, dataDir);
const knowledge = new KnowledgeStore(dataDir);
const githubAuth = new GitHubAppAuth(dataDir);
await githubAuth.load();
const storage = openStorage(dataDir);
const settings = await openSettings(dataDir, storage);
const providers = new ProviderRegistry()
  .register(githubProvider(githubAuth))
  .register(new LinearProvider(dataDir, storage.linearStore))
  .register(slackProvider())
  .register(webhookProvider())
  .register(scheduleProvider());
const publishers = new Map<string, ExternalActionPublisher>();
const compute = await wireCompute(dataDir, storage, settings);
const { resources } = compute;
// The scheduler and the Work service are built below: what comes first asks for them at each use.
const planView = createPlanView(storage, resources, () => scheduler);
const providerHost = createProviderHost({
  storage,
  settings,
  planView,
  publishers,
  work: () => work,
  commands: () => commands,
});
const permissions = githubPermissionPolicy(githubAuth, settings.execution);
const { checkouts, checks, tools } = wireTools({
  storage,
  resources,
  githubAuth,
  permissions,
  providers,
  providerHost,
  knowledge,
  scheduler: () => scheduler,
});
guardComputeSettings(storage, settings, compute);
await connectProviders(providers, providerHost, settings);
const scheduler: ExecutionScheduler = new ExecutionScheduler(
  schedulerOptions({
    storage,
    settings,
    compute,
    runtimes,
    knowledge,
    checkouts,
    checks,
    publishers,
    gitIdentity: permissions.botIdentity,
    issueTools: (executionId) => tools.issue(executionId),
  }),
);
const orchestration = createOrchestrationIntegration(
  storage.stores,
  settings.startup,
  resources,
  scheduler,
  settings.configuration,
);
const work: UnifiedWorkService = new UnifiedWorkService(storage.stores, settings.configuration, {
  scheduler,
  detectToolchains: githubToolchainDetector((repository) =>
    githubAuth.lease(repository, { permissions: { contents: "read" } }),
  ),
  backends: compute.catalog,
});
const commands: WorkCommands = new WorkCommands({
  works: storage.stores.works,
  configuration: settings.configuration,
  scheduler,
  intake: work,
});
const engine = createEngineLoop({
  resources,
  scheduler,
  retentionEnabled: () => settings.configuration.retention().enabled,
});
await prebuildImages(settings, compute.catalog);
const { server, executionServer, close, host, port, executionPort } = await createHttp({
  storage,
  settings,
  workRoute: {
    protectedRouter: unifiedWorkHttp(
      work,
      resources,
      (entry) => describePlan(planView, entry),
      new WorkReconciler(storage.stores, publishers),
    ),
    close: async () => {},
  },
  work,
  commands,
  planView,
  scheduler,
  catalog: compute.catalog,
  orchestration,
  tools,
  runtimes,
  githubAuth,
  knowledge,
  providers,
  providerHost,
});
server.listen(port, host, () =>
  console.log("Overlord single v2 engine listening on http://" + host + ":" + port),
);
if (executionServer && executionPort !== undefined)
  // Same host as the main listener unless overridden: in a cluster agents reach it via the Service.
  executionServer.listen(executionPort, process.env.OVERLORD_EXECUTION_HOST ?? host, () =>
    console.log("Overlord execution endpoint listening on port " + executionPort),
  );
// The engine starts after the listeners are up: reconciling environments and the first scheduling pass can take
// minutes on a cluster, and /health has to answer meanwhile or the startup probe restarts the Pod.
await engine.start();
const stopProviders = providers.start(providerHost);
const stopSupervision = startSupervision({
  storage,
  scheduler,
  planView,
  publishers,
  providers,
  providerHost,
});

async function shutdown() {
  const running = await drainForShutdown(scheduler, drainMs);
  if (running) console.log("Stopping with " + running + " job(s) still running");
  stopSupervision();
  stopProviders();
  await close();
  await engine.close();
  storage.linearStore.close();
  storage.database.close();
  controllerLock.release();
  process.exit(0);
}
process.once("SIGINT", () => void shutdown());
process.once("SIGTERM", () => void shutdown());
