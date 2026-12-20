import { randomUUID } from "node:crypto";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AgentStore } from "@overlord/core";
import { EnvironmentService, ExecutionScheduler } from "@overlord/core/application";
import { SqliteExecutionRepository } from "@overlord/core/adapters/sqlite-executions";
import { DirectoryWorkspaces } from "@overlord/core/adapters/directory-workspaces";
import { DockerExecutionBackend } from "@overlord/docker";
import { LinearStore } from "@overlord/linear";
import { FileBindingConfigurationStore } from "../../src/orchestration-config-store.js";
import { orchestrationConfigSchema } from "../../src/orchestration-config.js";
import { BackendCatalog } from "../../src/backend-catalog.js";
import { UnifiedWorkService } from "../../src/unified-work.js";
import { config } from "./orchestration.js";
import { FakeBackend } from "./environments.js";
import { FakeRuntime } from "./executions.js";

export async function fixture(executionOverrides: Record<string, unknown> = {}) {
  const directory = await mkdtemp(join(tmpdir(), "overlord-single-"));
  const database = join(directory, "state.db");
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
  raw.bindings = [
    {
      ...raw.bindings[0],
      integrationId: "linear:org",
      workspaceId: "empty",
      environmentId: "docker",
      match: {},
    },
  ];
  const settings = orchestrationConfigSchema.parse({
    ...raw,
    environmentManagement: { enabled: true },
    execution: { enabled: true, allowedCredentials: ["linear.write"], ...executionOverrides },
  });
  await writeFile(path, JSON.stringify(settings));
  const configuration = new FileBindingConfigurationStore(path, settings);
  const repository = new SqliteExecutionRepository(database);
  const store = new AgentStore(database);
  const linearStore = new LinearStore(database);
  const files = new DirectoryWorkspaces(join(directory, "files"), join(directory, "archives"));
  const resources = new EnvironmentService(
    repository,
    new Map([["docker", new FakeBackend("docker")]]),
    files,
    randomUUID,
    (value) => value,
  );
  const runtime = new FakeRuntime();
  const scheduler = new ExecutionScheduler(
    repository,
    resources,
    new Map([["runtime-x", runtime]]),
    new Map(),
    {
      async load() {
        return "Trusted instructions";
      },
    },
    randomUUID,
    settings.execution,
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
      repository.close();
      store.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}
