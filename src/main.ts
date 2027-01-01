import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import type { ExecutionScheduler, ExternalActionPublisher } from "@overlord/core/application";
import { GitHubAppAuth } from "@overlord/github";
import type { HttpExtension } from "@overlord/provider";
import { providerPlugins } from "./provider-plugins.js";
import { KnowledgeStore } from "./knowledge.js";
import { acquireControllerLock } from "./controller-lock.js";
import { createEngineLoop } from "./engine-loop.js";
import { createDataRetention } from "./data-retention.js";
import { createOrchestrationIntegration } from "./orchestration.js";
import { githubPermissionPolicy } from "./permission-policy.js";
import { ProviderRegistry } from "./providers/registry.js";
import { builtinRuntimes, createRuntimes } from "./runtimes.js";
import { drainForShutdown, shutdownDrainMs } from "./shutdown.js";
import type { UnifiedWorkService } from "./work/service.js";
import type { WorkCommands } from "./work/commands.js";
import { createPlanView, createStepGate } from "./wiring/approvals.js";
import { guardComputeSettings, prebuildImages, wireCompute } from "./wiring/compute.js";
import { createScheduler } from "./wiring/execution.js";
import { createHttp } from "./wiring/http.js";
import { connectProviders, createProviderHost } from "./wiring/providers.js";
import { openSettings } from "./wiring/settings.js";
import { openStorage } from "./wiring/storage.js";
import { startSupervision } from "./wiring/supervision.js";
import { wireTools } from "./wiring/tools.js";
import { wireWork } from "./wiring/work.js";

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
const providers = providerPlugins({
  githubAuth,
  dataDir,
  linearStore: storage.linearStore,
}).reduce((registry, provider) => registry.register(provider), new ProviderRegistry());
const publishers = new Map<string, ExternalActionPublisher>();
const compute = await wireCompute(dataDir, storage, settings);
const { resources } = compute;
// The scheduler and the Work service are built below: what comes first asks for them at each use.
const gate = createStepGate(storage, resources, () => commands);
const planView = createPlanView(storage, gate, () => scheduler);
const providerHost = createProviderHost({
  storage,
  settings,
  gate,
  publishers,
  work: () => work,
  commands: () => commands,
});
const permissions = githubPermissionPolicy(githubAuth, settings.execution);
const { checkouts, checks, rules, tools } = wireTools({
  storage,
  resources,
  githubAuth,
  permissions,
  providers,
  providerHost,
  knowledge,
  gate,
  scheduler: () => scheduler,
});
guardComputeSettings(storage, settings, compute);
await connectProviders(providers, providerHost, settings);
const scheduler: ExecutionScheduler = createScheduler({
  storage,
  settings,
  compute,
  runtimes,
  knowledge,
  checkouts,
  checks,
  rules,
  gate,
  publishers,
  gitIdentity: permissions.botIdentity,
  issueTools: (executionId) => tools.issue(executionId),
});
const orchestration = createOrchestrationIntegration(
  storage.stores,
  settings.startup,
  resources,
  scheduler,
  settings.configuration,
);
const {
  work,
  commands,
  route: workRoute,
}: { work: UnifiedWorkService; commands: WorkCommands; route: HttpExtension } = wireWork({
  storage,
  settings,
  compute,
  resources,
  scheduler,
  githubAuth,
  planView,
  publishers,
});
const engine = createEngineLoop({
  resources,
  scheduler,
  retentionEnabled: () => settings.configuration.retention().enabled,
  pruneData: createDataRetention({
    settings: () => settings.configuration.current().dataRetention,
    history: storage.history,
    inboxes: [(before) => storage.linearStore.prunePayloads(before)],
    works: storage.stores.works,
    environments: () => settings.configuration.current().environments,
    catalog: compute.catalog,
  }),
});
await prebuildImages(settings, compute.catalog);
const { server, executionServer, close, host, port, executionPort } = await createHttp({
  storage,
  settings,
  workRoute,
  work,
  commands,
  planView,
  gate,
  scheduler,
  catalog: compute.catalog,
  orchestration,
  tools,
  runtimes,
  githubAuth,
  knowledge,
  providers,
  providerHost,
  reconciliation: engine.reconciliation,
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
  gate,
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
