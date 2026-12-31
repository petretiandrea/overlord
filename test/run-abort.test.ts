import assert from "node:assert/strict";
import test from "node:test";
import { spawn } from "node:child_process";
import { mkdtemp, rm, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { EnvironmentInstance } from "@overlord/core/domain";
import { DockerExecutionBackend, type DockerCommand } from "@overlord/docker";

const instance: EnvironmentInstance = {
  id: "environment",
  backend: "docker",
  providerResourceId: "container",
  definitionId: "node",
  definitionVersion: 1,
  fingerprint: "spec-v1",
  scope: { kind: "work", key: "work-1", tenantId: "tenant" },
  state: "ready",
  createdAt: new Date().toISOString(),
  expiresAt: new Date(Date.now() + 120000).toISOString(),
};

/**
 * A Docker CLI whose containers are host processes. As with the real one, aborting the client of
 * `exec` leaves the command running, and only `rm` or a signal inside the container stops it.
 */
function fakeDocker() {
  const container = { removed: false };
  const command: DockerCommand = (args, signal, input, onLine) => {
    if (args[0] === "rm") container.removed = true;
    if (args[0] !== "exec") {
      if (container.removed)
        return Promise.resolve({ exitCode: 1, output: "Error: No such container" });
      const labels = {
        "io.overlord.v2.owner": "owner",
        "io.overlord.v2.instance": JSON.stringify(instance),
      };
      return Promise.resolve({
        exitCode: 0,
        output: JSON.stringify([
          { Id: "container", State: { Running: true }, Config: { Labels: labels } },
        ]),
      });
    }
    const [executable, ...rest] = args.slice(args.indexOf("--") + 2);
    return new Promise((resolve, reject) => {
      // `docker exec` starts every command in a session of its own.
      const child = spawn(executable, rest, { detached: true });
      let output = "";
      const collect = (chunk: Buffer) => {
        output += chunk.toString();
        for (const line of chunk.toString().split("\n")) if (line) onLine?.(line);
      };
      child.stdout.on("data", collect);
      child.stderr.on("data", collect);
      child.on("error", reject);
      child.on("close", (code) => resolve({ exitCode: code ?? 1, output }));
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      child.stdin.on("error", () => {});
      child.stdin.end(input ?? "");
    });
  };
  return { container, command };
}

/** Some sandboxes refuse every signal between processes; nothing can be killed there. */
function canSignal() {
  const child = spawn("sleep", ["5"]);
  try {
    return child.kill("SIGKILL");
  } catch {
    return false;
  }
}

const shell = (script: string, onLine?: (line: string) => void) => ({
  executable: "sh",
  args: ["-c", script],
  cwd: "/workspace",
  environment: {},
  onLine,
});

test(
  "Docker cancel kills the command and its children but keeps the container",
  { skip: (process.platform !== "linux" || !canSignal()) && "needs Linux signals" },
  async () => {
    const folder = await mkdtemp(join(tmpdir(), "overlord-abort-"));
    const docker = fakeDocker();
    const backend = new DockerExecutionBackend("owner", "/unused", docker.command);
    const controller = new AbortController();
    try {
      // A child in the same group, and one that left for a session of its own.
      const running = backend.exec(
        instance,
        shell(
          `(sleep 1; touch ${folder}/child) & setsid sh -c 'sleep 1; touch ${folder}/session' & echo started; wait`,
          (line) => {
            if (line === "started") controller.abort();
          },
        ),
        controller.signal,
      );
      await assert.rejects(running);
      assert.equal(docker.container.removed, false);
      const after = await backend.exec(instance, shell("echo alive"), AbortSignal.timeout(10000));
      assert.equal(after.output, "alive\n");
      await sleep(1500);
      await assert.rejects(access(join(folder, "child")));
      await assert.rejects(access(join(folder, "session")));
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  },
);

test("Docker cancel removes the container when the command cannot be killed", async () => {
  const docker = fakeDocker();
  const controller = new AbortController();
  const backend = new DockerExecutionBackend("owner", "/unused", (args, signal, input) => {
    if (args[0] !== "exec") return docker.command(args, signal, input);
    if (controller.signal.aborted) return Promise.resolve({ exitCode: 1, output: "" });
    controller.abort();
    return Promise.reject(controller.signal.reason);
  });
  await assert.rejects(backend.exec(instance, shell("true"), controller.signal));
  assert.equal(docker.container.removed, true);
});
