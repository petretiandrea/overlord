import { onDatabase, openStores } from "./sqlite.js";
import { randomUUID } from "node:crypto";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AgentStore } from "@overlord/core";
import {
  EnvironmentService,
  ExecutionScheduler,
  type ExternalActionPublisher,
} from "@overlord/core/application";
import { DirectoryWorkspaces } from "@overlord/core/adapters/directory-workspaces";
import { DockerExecutionBackend } from "@overlord/docker";
import { LinearStore } from "@overlord/linear";
import { DatabaseConfigurationStore } from "../../src/orchestration-config-store.js";
import { orchestrationConfigSchema } from "../../src/orchestration-config.js";
import { BackendCatalog } from "../../src/backend-catalog.js";
import { UnifiedWorkService } from "../../src/unified-work.js";
import { config } from "./orchestration.js";
import { FakeBackend } from "./environments.js";
import { FakeRuntime } from "./executions.js";

export async function fixture(executionOverrides: Record<string, unknown> = {}) {
  const directory = await mkdtemp(join(tmpdir(), "overlord-single-"));
  const database = join(directory, "execution.db");
  const path = join(directory, "orchestration.json");
  const raw = config();
  raw.agents[0].runtime = "runtime-x";
  raw.workspaces = [
    {
      id: "empty",
      version: 1,
      provider: "directory",
      isolation: "per_work",
    },
  ];
  raw.environments = [
    { id: "docker", version: 1, backend: "docker", capabilities: ["exec"], configuration: {} },
  ];
  raw.integrations.push({
    id: "manual",
    provider: "manual",
    eventTypes: ["work.requested", "input.received"],
    createWorkOn: ["work.requested"],
  });
  raw.integrations[0].id = "linear:org";
  raw.integrations[0].eventTypes = ["work.requested", "input.received", "work.cancel.requested"];
  raw.profiles = [{ ...raw.profiles[0], defaultEnvironment: "docker" }];
  // One rule per source of requests, all choosing the same Team.
  raw.intakeRules = ["linear:org", "github", "slack", "webhook", "schedule"].map(
    (integrationId) => ({
      ...raw.intakeRules[0],
      id: integrationId === "linear:org" ? "alpha" : integrationId,
      integrationId,
      match: {},
    }),
  );
  const settings = orchestrationConfigSchema.parse({
    ...raw,
    environmentManagement: { enabled: true },
    execution: {
      enabled: true,
      allowedCredentials: ["linear.write"],
      allowedActions: ["resource.comment"],
      ...executionOverrides,
    },
  });
  await writeFile(path, JSON.stringify(settings));
  const configuration = onDatabase(database, (db) => DatabaseConfigurationStore.open(db, settings));
  const repository = openStores(database);
  const store = onDatabase(database, (db) => new AgentStore(db));
  const linearStore = new LinearStore(join(directory, "state.db"));
  const files = new DirectoryWorkspaces(join(directory, "files"), join(directory, "archives"));
  const resources = new EnvironmentService(
    repository,
    new Map([["docker", new FakeBackend("docker")]]),
    files,
    randomUUID,
    (value) => value,
  );
  const runtime = new FakeRuntime();
  /** Shared with the Linear intake, which registers its publisher here the way the composition root does. */
  const publishers = new Map<string, ExternalActionPublisher>();
  const scheduler = new ExecutionScheduler(
    repository,
    resources,
    new Map([["runtime-x", runtime]]),
    publishers,
    {
      async load() {
        return "Trusted instructions";
      },
    },
    randomUUID,
    // As the composition root wires it: saved changes reach the scheduler without a restart.
    () => configuration.execution(),
  );
  const dockerRules = new DockerExecutionBackend("fixture", directory);
  const backends = new BackendCatalog([
    {
      key: "docker",
      capabilities: {
        exec: true,
        blueprint: "required",
        persistentVolume: true,
        cancellation: true,
      },
      workspaceProvider: "directory",
      validateDefinition: (definition) => dockerRules.validateDefinition(definition),
    },
  ]);
  const service = new UnifiedWorkService(repository, configuration, scheduler, undefined, backends);
  return {
    directory,
    database,
    path,
    publishers,
    settings,
    configuration,
    repository,
    store,
    linearStore,
    files,
    resources,
    runtime,
    scheduler,
    service,
    backends,
    async close() {
      await scheduler.close();
      linearStore.close();
      configuration.close();
      repository.close();
      store.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}
