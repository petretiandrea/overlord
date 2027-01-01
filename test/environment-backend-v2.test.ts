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

test(
  "Docker preserves mounted dirty files across replacement and stops remote commands on cancellation",
  { skip: process.env.OVERLORD_V2_DOCKER_TEST !== "1" },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "overlord-volume-v2-"));
    const path = join(root, "repo");
    await mkdir(path);
    await chmod(path, 0o777);
    const location = await realpath(path);
    let execStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      execStarted = resolve;
    });
    let cancelRun = false;
    const backend = new DockerExecutionBackend(`test-${randomUUID()}`, root, (args, signal) => {
      const result = run("docker", args, { signal });
      if (cancelRun && args[0] === "exec") execStarted();
      return result;
    });
    const request = spec("docker", location);
    const signal = AbortSignal.timeout(30000);
    try {
      const first = await backend.provision(request, signal);
      const written = await backend.exec(
        first,
        {
          executable: "sh",
          args: ["-c", "printf patch > dirty.txt"],
          cwd: "/workspace",
          environment: {},
        },
        signal,
      );
      assert.equal(written.exitCode, 0);
      await backend.destroy(first, signal);
      assert.equal(await readFile(join(location, "dirty.txt"), "utf8"), "patch");
      const second = await backend.provision({ ...request, instanceId: randomUUID() }, signal);
      const read = await backend.exec(
        second,
        { executable: "cat", args: ["dirty.txt"], cwd: "/workspace", environment: {} },
        signal,
      );
      assert.equal(read.output, "patch");
      cancelRun = true;
      const controller = new AbortController();
      const running = backend.exec(
        second,
        { executable: "sh", args: ["-c", "sleep 60"], cwd: "/workspace", environment: {} },
        controller.signal,
      );
      const rejected = assert.rejects(running);
      await started;
      controller.abort();
      await rejected;
      assert.equal((await backend.inspect(second, signal)).state, "ready");
      assert.equal(await readFile(join(location, "dirty.txt"), "utf8"), "patch");
    } finally {
      for (const resource of await backend.listManaged(AbortSignal.timeout(30000)))
        await backend.destroy(resource, AbortSignal.timeout(30000));
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("Docker configuration rejects unsupported privileges/mounts before provider calls", async () => {
  const backend = new DockerExecutionBackend("test", "unused", async () => {
    throw new Error("Must not call Docker");
  });
  const request = spec("docker", "unused");
  const configurations: Record<string, string>[] = [{ privileged: "true" }, { user: "0:0" }];
  for (const configuration of configurations) {
    await assert.rejects(
      backend.provision(
        { ...request, definition: { ...request.definition, configuration } },
        AbortSignal.timeout(5000),
      ),
      (error: unknown) =>
        error instanceof EnvironmentError &&
        ["policy_denied", "unsupported_capability"].includes(error.code),
    );
  }
});

test("Docker transport failures never masquerade as absent compute or expose command output", async () => {
  const backend = new DockerExecutionBackend("test", "unused", async () => ({
    exitCode: 1,
    output: "Cannot connect to Docker; TOKEN=secret",
  }));
  const request = spec("docker", "unused");
  const instance = {
    id: request.instanceId,
    backend: "docker",
    providerResourceId: "id",
    definitionId: "node",
    definitionVersion: 1,
    fingerprint: "fingerprint",
    scope: request.scope,
    state: "ready" as const,
    createdAt: new Date().toISOString(),
    expiresAt: request.expiresAt,
  };
  await assert.rejects(
    backend.inspect(instance, AbortSignal.timeout(5000)),
    (error: unknown) =>
      error instanceof EnvironmentError &&
      error.code === "infrastructure" &&
      !error.message.includes("secret"),
  );
});
