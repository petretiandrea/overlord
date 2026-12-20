import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, rm, chmod, realpath, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { DockerExecutionBackend } from "@overlord/docker";
import { EnvironmentError } from "@overlord/core/domain";
import type { EnvironmentSpec, ExecutionBackend } from "@overlord/core/application";
import {
  executionBackendContract,
  ProcessFakeBackend,
  type BackendFixture,
} from "./fixtures/backend-contract.js";
import { run } from "@overlord/core";

const nodeBlueprint = {
  base: "node:22",
  initialize: [],
  setup: [],
  verify: [],
  timeoutMs: 600000,
  env: {},
  cache: false,
};

function spec(backend: string, location: string): EnvironmentSpec {
  return {
    instanceId: randomUUID(),
    definition: {
      id: "node",
      version: 1,
      backend,
      capabilities: ["exec"],
      configuration: {},
      blueprint: nodeBlueprint,
    },
    scope: { kind: "work", key: "work-1", tenantId: "tenant" },
    fingerprint: "spec-v1",
    expiresAt: new Date(Date.now() + 120000).toISOString(),
    workspace: {
      id: "workspace",
      workId: "work-1",
      definitionId: "repo",
      location,
      artifactRef: null,
    },
  };
}

async function folderFixture(
  backendKey: string,
  create: (root: string) => ExecutionBackend,
): Promise<BackendFixture> {
  const root = await mkdtemp(join(tmpdir(), "overlord-backend-v2-"));
  const directory = join(root, "repo");
  await mkdir(directory);
  await chmod(directory, 0o755);
  const location = await realpath(directory);
  return {
    backend: create(root),
    backendKey,
    workspace: {
      id: "workspace",
      workId: "work-1",
      definitionId: "repo",
      location,
      artifactRef: null,
    },
    dispose: () => rm(root, { recursive: true, force: true }),
  };
}

executionBackendContract(
  "Fake",
  () => folderFixture("compute-x", () => new ProcessFakeBackend()),
  true,
);
executionBackendContract(
  "Docker",
  () => folderFixture("docker", (root) => new DockerExecutionBackend(`test-${randomUUID()}`, root)),
  process.env.OVERLORD_V2_DOCKER_TEST === "1",
);
