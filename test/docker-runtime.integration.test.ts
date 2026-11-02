import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { DockerEnvironment } from "@overlord/docker";
import { listRuntimeCodexModels } from "@overlord/codex";

test(
  "Docker image runtime starts, resumes and stops workspace",
  {
    skip: process.env.RUN_DOCKER_INTEGRATION !== "1",
    timeout: 120_000,
  },
  async () => {
    const root = mkdtempSync(join(tmpdir(), "overlord-direct-docker-"));
    const workRoot = join(root, "work");
    const workspace = join(workRoot, "task-1", "repo");
    mkdirSync(workspace, { recursive: true });
    const environment = new DockerEnvironment(workRoot);
    try {
      const config = { type: "docker" as const, image: "node:24-bookworm-slim" };
      const first = await environment.start(workspace, config, new AbortController().signal);
      assert.equal(first.resource.provider, "docker");
      assert.equal(first.cwd, "/workspace");
      assert.equal((await first.run(["node", "-p", "process.cwd()"])).output.trim(), "/workspace");
      await environment.suspend(workspace);
      assert.equal(await environment.inspect(workspace), null);
      const resumed = await environment.start(workspace, config, new AbortController().signal);
      assert.equal(resumed.resource.id, first.resource.id);
    } finally {
      await environment.stop(workspace);
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test(
  "Dockerfile runtime builds image and runs setup inside workspace",
  {
    skip: process.env.RUN_DOCKER_INTEGRATION !== "1",
    timeout: 120_000,
  },
  async () => {
    const root = mkdtempSync(join(tmpdir(), "overlord-direct-build-"));
    const workRoot = join(root, "work");
    const workspace = join(workRoot, "task-2", "repo");
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, "Dockerfile"), "FROM node:24-bookworm-slim\n");
    writeFileSync(join(workspace, "setup.sh"), "echo setup >> lifecycle.txt\n");
    writeFileSync(join(workspace, "teardown.sh"), "echo teardown >> lifecycle.txt\n");
    const environment = new DockerEnvironment(workRoot);
    const events: { hook: string; phase: string; durationMs?: number; exitCode?: number }[] = [];
    environment.setLifecycleEvents((_workspace, event) => events.push(event));
    try {
      const session = await environment.start(
        workspace,
        {
          type: "docker",
          dockerfile: "Dockerfile",
          context: ".",
          setup: ["echo ready > setup.txt"],
          setupScript: "setup.sh",
          teardownScript: "teardown.sh",
        },
        new AbortController().signal,
      );
      assert.equal((await session.run(["cat", "setup.txt"])).output.trim(), "ready");
      assert.equal(
        events.filter((event) => event.hook === "setup" && event.phase === "completed").length,
        2,
      );
      assert.equal(
        events.some(
          (event) =>
            event.hook === "setup" && event.exitCode === 0 && event.durationMs !== undefined,
        ),
        true,
      );
      writeFileSync(join(workspace, "teardown.sh"), "echo changed >> lifecycle.txt\n");
      await environment.suspend(workspace);
      await environment.start(
        workspace,
        {
          type: "docker",
          dockerfile: "Dockerfile",
          context: ".",
          setupScript: "setup.sh",
          teardownScript: "teardown.sh",
        },
        new AbortController().signal,
      );
      assert.equal(readFileSync(join(workspace, "lifecycle.txt"), "utf8"), "setup\n");
      await environment.suspend(workspace);
      await environment.stop(workspace);
      assert.equal(readFileSync(join(workspace, "lifecycle.txt"), "utf8"), "setup\nteardown\n");
      assert.equal(
        events.some(
          (event) =>
            event.hook === "teardown" && event.phase === "completed" && event.exitCode === 0,
        ),
        true,
      );
    } finally {
      await environment.stop(workspace);
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test(
  "bundled Docker runtime includes Codex and Git",
  {
    skip: process.env.RUN_DOCKER_INTEGRATION !== "1",
    timeout: 180_000,
  },
  async () => {
    const root = mkdtempSync(join(tmpdir(), "overlord-bundled-docker-"));
    const workRoot = join(root, "work");
    const workspace = join(workRoot, "task-3", "repo");
    mkdirSync(workspace, { recursive: true });
    const environment = new DockerEnvironment(workRoot);
    try {
      const session = await environment.start(
        workspace,
        { type: "docker-default" },
        new AbortController().signal,
      );
      assert.equal((await session.run(["git", "--version"])).exitCode, 0);
      assert.equal((await session.run(["codex", "--version"])).exitCode, 0);
      const catalog = await listRuntimeCodexModels(session, "codex", new AbortController().signal);
      assert.ok(catalog.length > 0);
      assert.ok(catalog.some((model) => model.isDefault));
    } finally {
      await environment.stop(workspace);
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test(
  "Docker runtime removes orphan before starting workspace",
  {
    skip: process.env.RUN_DOCKER_INTEGRATION !== "1",
    timeout: 120_000,
  },
  async () => {
    const root = mkdtempSync(join(tmpdir(), "overlord-orphan-docker-"));
    const workRoot = join(root, "work");
    const workspace = join(workRoot, "task-4", "repo");
    mkdirSync(workspace, { recursive: true });
    const orphan = execFileSync(
      "docker",
      ["run", "-d", "--label", "overlord.task=task-4", "node:24-bookworm-slim", "sleep", "600"],
      { encoding: "utf8" },
    ).trim();
    const environment = new DockerEnvironment(workRoot);
    try {
      const session = await environment.start(
        workspace,
        { type: "docker", image: "node:24-bookworm-slim" },
        new AbortController().signal,
      );
      assert.notEqual(session.resource.id, orphan);
      assert.throws(() => execFileSync("docker", ["inspect", orphan], { stdio: "ignore" }));
    } finally {
      await environment.stop(workspace);
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test(
  "teardown failure reports error and still removes container",
  {
    skip: process.env.RUN_DOCKER_INTEGRATION !== "1",
    timeout: 120_000,
  },
  async () => {
    const root = mkdtempSync(join(tmpdir(), "overlord-teardown-failure-"));
    const workRoot = join(root, "work");
    const workspace = join(workRoot, "task-5", "repo");
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, "teardown.sh"), "exit 17\n");
    const environment = new DockerEnvironment(workRoot);
    try {
      await environment.start(
        workspace,
        { type: "docker", image: "node:24-bookworm-slim", teardownScript: "teardown.sh" },
        new AbortController().signal,
      );
      await assert.rejects(
        environment.stop(workspace),
        /teardownScript failed.*docker failed \(17\)/,
      );
      assert.equal(await environment.inspect(workspace), null);
    } finally {
      await environment.stop(workspace);
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test(
  "teardown timeout removes container and records failure",
  { skip: process.env.RUN_DOCKER_INTEGRATION !== "1", timeout: 120_000 },
  async () => {
    const root = mkdtempSync(join(tmpdir(), "overlord-teardown-timeout-"));
    const workRoot = join(root, "work");
    const workspace = join(workRoot, "task-6", "repo");
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, "teardown.sh"), "sleep 10\necho done > teardown.txt\n");
    const environment = new DockerEnvironment(workRoot, undefined, undefined, 500);
    const events: { hook: string; phase: string; error?: string }[] = [];
    environment.setLifecycleEvents((_workspace, event) => events.push(event));
    try {
      await environment.start(
        workspace,
        { type: "docker", image: "node:24-bookworm-slim", teardownScript: "teardown.sh" },
        new AbortController().signal,
      );
      await assert.rejects(environment.stop(workspace), /teardownScript failed/);
      assert.equal(await environment.inspect(workspace), null);
      assert.equal(events.at(-1)?.phase, "failed");
      assert.match(events.at(-1)?.error ?? "", /Timed out/);
      assert.equal(readFileSync(join(workspace, "teardown.sh"), "utf8").startsWith("sleep"), true);
    } finally {
      await environment.stop(workspace);
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test(
  "recovery skips teardown with uncertain prior execution",
  { skip: process.env.RUN_DOCKER_INTEGRATION !== "1", timeout: 120_000 },
  async () => {
    const root = mkdtempSync(join(tmpdir(), "overlord-teardown-recovery-"));
    const workRoot = join(root, "work");
    const workspace = join(workRoot, "task-7", "repo");
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, "teardown.sh"), "echo teardown >> lifecycle.txt\n");
    const environment = new DockerEnvironment(workRoot);
    const events: { hook: string; phase: string }[] = [];
    environment.setLifecycleEvents((_workspace, event) => events.push(event));
    try {
      const config = {
        type: "docker" as const,
        image: "node:24-bookworm-slim",
        teardownScript: "teardown.sh",
      };
      const first = await environment.start(workspace, config, new AbortController().signal);
      writeFileSync(join(workRoot, "task-7", "teardown-hook"), "running");
      const recovered = new DockerEnvironment(workRoot);
      recovered.setLifecycleEvents((_workspace, event) => events.push(event));
      await recovered.recoverInterruptedTeardowns();
      assert.equal(await recovered.inspect(workspace), null);
      const second = await recovered.start(workspace, config, new AbortController().signal);
      assert.notEqual(second.resource.id, first.resource.id);
      assert.equal(
        events.some((event) => event.hook === "teardown" && event.phase === "uncertain"),
        true,
      );
      assert.throws(() => readFileSync(join(workspace, "lifecycle.txt"), "utf8"));
      await recovered.stop(workspace);
      assert.equal(readFileSync(join(workspace, "lifecycle.txt"), "utf8"), "teardown\n");
    } finally {
      await environment.stop(workspace);
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test(
  "concurrent stops run teardown once",
  { skip: process.env.RUN_DOCKER_INTEGRATION !== "1", timeout: 120_000 },
  async () => {
    const root = mkdtempSync(join(tmpdir(), "overlord-teardown-concurrent-"));
    const workRoot = join(root, "work");
    const workspace = join(workRoot, "task-8", "repo");
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, "teardown.sh"), "sleep 1\necho teardown >> lifecycle.txt\n");
    const environment = new DockerEnvironment(workRoot);
    const phases: string[] = [];
    environment.setLifecycleEvents((_workspace, event) => {
      if (event.hook === "teardown") phases.push(event.phase);
    });
    try {
      await environment.start(
        workspace,
        { type: "docker", image: "node:24-bookworm-slim", teardownScript: "teardown.sh" },
        new AbortController().signal,
      );
      await Promise.all([environment.stop(workspace), environment.stop(workspace)]);
      assert.equal(readFileSync(join(workspace, "lifecycle.txt"), "utf8"), "teardown\n");
      assert.deepEqual(phases, ["started", "completed"]);
      assert.equal(await environment.inspect(workspace), null);
    } finally {
      await environment.stop(workspace);
      rmSync(root, { recursive: true, force: true });
    }
  },
);
