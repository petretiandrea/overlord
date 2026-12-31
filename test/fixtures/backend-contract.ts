import type { StageReporter } from "@overlord/core/application";
import assert from "node:assert/strict";
import test from "node:test";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { EnvironmentError } from "@overlord/core/domain";
import type { EnvironmentInstance, WorkspaceInstance } from "@overlord/core/domain";
import type { Command, EnvironmentSpec, ExecutionBackend } from "@overlord/core/application";
import { FakeBackend } from "./environments.js";

/**
 * What each backend supplies to the shared suite (ADR 0013): a backend plus a scratch workspace it
 * can mount (host folder for Fake/Docker, a PVC created by the fixture for Kubernetes).
 */
export interface BackendFixture {
  backend: ExecutionBackend;
  /** Backend key written in the environment definition. */
  backendKey: string;
  workspace: WorkspaceInstance;
  /** Base image of the environments; defaults to node:22 (Kubernetes supplies its agent image). */
  image?: string;
  /** Removes the workspace and anything the backend left behind. */
  dispose(): Promise<void>;
}

const nodeBlueprint = {
  base: "node:22",
  initialize: [],
  setup: [],
  verify: [],
  timeoutMs: 600000,
  env: {},
  cache: false,
};

export function environmentSpec(fixture: BackendFixture): EnvironmentSpec {
  return {
    instanceId: randomUUID(),
    definition: {
      id: "node",
      version: 1,
      backend: fixture.backendKey,
      capabilities: ["exec"],
      configuration: {},
      blueprint: { ...nodeBlueprint, base: fixture.image ?? nodeBlueprint.base },
    },
    scope: { kind: "work", key: "work-1", tenantId: "tenant" },
    fingerprint: "spec-v1",
    expiresAt: new Date(Date.now() + 120000).toISOString(),
    workspace: fixture.workspace,
  };
}

const shell = (script: string, extra: Partial<Command> = {}): Command => ({
  executable: "sh",
  args: ["-c", script],
  cwd: "/workspace",
  environment: {},
  ...extra,
});

/**
 * One contract suite for every ExecutionBackend. Assertions never depend on how the backend stores
 * the workspace: they only go through the port. Optional ports are covered by conditional cases.
 */
export function executionBackendContract(
  name: string,
  open: () => Promise<BackendFixture>,
  enabled: boolean,
) {
  async function withBackend(
    body: (fixture: BackendFixture, request: EnvironmentSpec, signal: AbortSignal) => Promise<void>,
  ) {
    const fixture = await open();
    const { backend } = fixture;
    try {
      await body(fixture, environmentSpec(fixture), AbortSignal.timeout(120000));
    } finally {
      for (const resource of await backend.listManaged(AbortSignal.timeout(30000)))
        await backend.destroy(resource, AbortSignal.timeout(30000));
      await fixture.dispose();
    }
  }

  test(
    `${name} backend contract: provision/inspect/exec/destroy, idempotency and normalized errors`,
    { skip: !enabled },
    () =>
      withBackend(async ({ backend }, request, signal) => {
        const stages: string[] = [];
        const instance = await backend.provision(request, signal, (name) => stages.push(name));
        assert.equal(instance.state, "ready");
        assert.ok(stages.length > 0 && stages.every(Boolean), "it names where the time goes");
        assert.equal(
          (await backend.provision(request, signal)).providerResourceId,
          instance.providerResourceId,
        );
        assert.equal((await backend.inspect(instance, signal)).state, "ready");
        const result = await backend.exec(instance, shell("printf 'ok\\n'"), signal);
        assert.equal(result.exitCode, 0);
        assert.equal(result.output, "ok\n");
        assert.ok(
          (await backend.listManaged(signal)).some((resource) => resource.id === instance.id),
        );
        await assert.rejects(
          backend.provision({ ...request, fingerprint: "incompatible" }, signal),
          (error: unknown) => error instanceof EnvironmentError && error.code === "policy_denied",
        );
        await backend.destroy(instance, signal);
        await backend.destroy(instance, signal);
        assert.equal((await backend.inspect(instance, signal)).state, "terminated");
        await assert.rejects(
          backend.exec(instance, { ...shell(""), args: [] }, signal),
          (error: unknown) => error instanceof EnvironmentError && error.code === "not_found",
        );
        const canceled = new AbortController();
        canceled.abort();
        await assert.rejects(
          backend.provision({ ...request, instanceId: randomUUID() }, canceled.signal),
        );
      }),
  );

  test(
    `${name} validateDefinition: a valid definition has no errors, a foreign key is reported`,
    { skip: !enabled },
    () =>
      withBackend(async ({ backend }, request) => {
        if (!backend.validateDefinition) return; // optional port: nothing to assert
        assert.deepEqual(backend.validateDefinition(request.definition), []);
        const errors = backend.validateDefinition({
          ...request.definition,
          configuration: { "not-a-real-key": "x" },
        });
        assert.ok(errors.length > 0);
        assert.ok(errors.every((error) => typeof error === "string" && error.length > 0));
      }),
  );

  test(`${name} preflight: reports readiness checks and never throws`, { skip: !enabled }, () =>
    withBackend(async ({ backend }, _request, signal) => {
      if (!backend.preflight) return; // optional port
      const checks = await backend.preflight(signal);
      assert.ok(Array.isArray(checks));
      for (const check of checks) {
        assert.ok(check.id && check.label && check.detail);
        assert.ok(["ok", "problem", "warning", "building"].includes(check.status));
      }
    }),
  );

  test(`${name} exec: stdin reaches the command and EOF lets it finish`, { skip: !enabled }, () =>
    withBackend(async ({ backend }, request, signal) => {
      const instance = await backend.provision(request, signal);
      const result = await backend.exec(
        instance,
        { executable: "cat", args: [], cwd: "/workspace", environment: {}, input: "from stdin\n" },
        AbortSignal.any([signal, AbortSignal.timeout(30000)]),
      );
      assert.equal(result.exitCode, 0);
      assert.equal(result.output, "from stdin\n");
    }),
  );

  test(
    `${name} exec: the per-execution environment arrives intact and leaves stdin to the command`,
    { skip: !enabled },
    () =>
      withBackend(async ({ backend }, request, signal) => {
        const instance = await backend.provision(request, signal);
        const environment = {
          PLAIN: "value",
          QUOTED: `it's "quoted" $(echo no) \\ \`no\``,
          MULTILINE: "first\n\nlast\n",
          SPACED: "  spaced  ",
          EMPTY: "",
        };
        const script = `printf '[%s]' "$PLAIN" "$QUOTED" "$MULTILINE" "$SPACED" "\${EMPTY-unset}"; cat`;
        const result = await backend.exec(
          instance,
          shell(script, { environment, input: "from stdin\n" }),
          AbortSignal.any([signal, AbortSignal.timeout(30000)]),
        );
        assert.equal(result.exitCode, 0);
        const expected = Object.values(environment)
          .map((value) => `[${value}]`)
          .join("");
        assert.equal(result.output, `${expected}from stdin\n`);
      }),
  );

  test(`${name} exec: a non-zero exit code is reported faithfully`, { skip: !enabled }, () =>
    withBackend(async ({ backend }, request, signal) => {
      const instance = await backend.provision(request, signal);
      const result = await backend.exec(instance, shell("echo boom; exit 7"), signal);
      assert.equal(result.exitCode, 7);
      assert.match(result.output, /boom/);
    }),
  );

  test(
    `${name} exec: cancel kills the whole process group, children included`,
    { skip: !enabled },
    () =>
      withBackend(async ({ backend }, request, signal) => {
        if (!backend.capabilities().cancellation) return; // optional port: nothing to assert
        const instance = await backend.provision(request, signal);
        const controller = new AbortController();
        // The grandchild would create "survivor" after 3s unless the cancel kills it too.
        const running = backend.exec(
          instance,
          shell("(sleep 3 && touch survivor) & echo started; wait", {
            onLine: (line) => {
              if (line.includes("started")) controller.abort();
            },
          }),
          controller.signal,
        );
        await assert.rejects(running);
        // The environment outlives the cancel: a runtime still has to read its files back.
        assert.equal((await backend.inspect(instance, signal)).state, "ready");
        const after = await backend.exec(instance, shell("echo alive"), signal);
        assert.equal(after.output, "alive\n");
        await sleep(5000);
        const fresh = await backend.provision({ ...request, instanceId: randomUUID() }, signal);
        const probe = await backend.exec(
          fresh,
          shell("test -e survivor && echo survived || echo clean"),
          signal,
        );
        assert.equal(probe.output.trim(), "clean");
      }),
  );

  test(
    `${name} workspace: files survive destroying and replacing the environment`,
    { skip: !enabled },
    () =>
      withBackend(async ({ backend }, request, signal) => {
        if (!backend.capabilities().persistentVolume) return; // optional port
        const first = await backend.provision(request, signal);
        assert.equal(
          (await backend.exec(first, shell("printf kept > dirty.txt"), signal)).exitCode,
          0,
        );
        await backend.destroy(first, signal);
        const second = await backend.provision({ ...request, instanceId: randomUUID() }, signal);
        const read = await backend.exec(second, shell("cat dirty.txt"), signal);
        assert.equal(read.output, "kept");
      }),
  );
}

/**
 * Windows has no process groups, and `taskkill /T` follows Windows parent links, which MSYS (the
 * sh of Git for Windows) breaks: a forked child can be re-parented to a dead intermediate process,
 * so `sleep` escaped the kill and kept the stdio pipes open (the cancel then hung until it ended).
 * MSYS keeps real POSIX process groups assigned at fork, so we resolve the MSYS pid of the leader
 * from its Windows pid and kill the whole group; taskkill stays as a fallback for the tree.
 */
function killWindowsProcessGroup(winpid: number, knownGroup?: string): string | undefined {
  let group = knownGroup;
  if (!group) {
    // Resolved on the first kill and then remembered: once the leader is dead it is no longer listed.
    const table = spawnSync("ps", ["-W"], { encoding: "utf8" });
    const row = table.stdout
      ?.split("\n")
      .map((line) => line.trim().split(/\s+/))
      .find((columns) => columns[3] === String(winpid));
    if (row?.[0] && /^\d+$/.test(row[0])) group = row[0];
  }
  if (group) spawnSync("sh", ["-c", 'kill -9 -- "-$1"', "kill-group", group], { stdio: "ignore" });
  spawnSync("taskkill", ["/pid", String(winpid), "/T", "/F"], { stdio: "ignore" });
  return group;
}

/**
 * Fake backend whose exec really runs the command (in its own process group) on the host, with
 * /workspace mapped to the folder in the spec, so the shared exec cases are meaningful on it.
 */
export class ProcessFakeBackend extends FakeBackend {
  private readonly folders = new Map<string, string>();
  override async provision(spec: EnvironmentSpec, signal: AbortSignal, stage?: StageReporter) {
    const instance = await super.provision(spec, signal, stage);
    this.folders.set(instance.id, spec.workspace.location);
    return instance;
  }
  override async exec(instance: EnvironmentInstance, command: Command, signal: AbortSignal) {
    if ((await this.inspect(instance, signal)).state !== "ready")
      throw new EnvironmentError("not_found", "Environment not running");
    const folder = this.folders.get(instance.id);
    if (!folder) throw new EnvironmentError("not_found", "Environment not running");
    const cwd = command.cwd.replace(/^\/workspace/, folder);
    return new Promise<{ exitCode: number; output: string }>((resolve, reject) => {
      const child = spawn(command.executable, [...command.args], {
        cwd,
        env: { ...process.env, ...command.environment },
        detached: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
      let group: string | undefined;
      const kill = () => {
        if (child.pid === undefined) return;
        if (process.platform === "win32") group = killWindowsProcessGroup(child.pid, group);
        else process.kill(-child.pid, "SIGKILL");
      };
      let output = "";
      let pending = "";
      const collect = (chunk: Buffer) => {
        const text = chunk.toString();
        output += text;
        pending += text;
        const lines = pending.split("\n");
        pending = lines.pop() ?? "";
        for (const line of lines) command.onLine?.(line);
      };
      child.stdout.on("data", collect);
      child.stderr.on("data", collect);
      child.on("error", reject);
      let killer: NodeJS.Timeout | undefined;
      child.on("close", (code) => {
        clearInterval(killer);
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) reject(signal.reason);
        else resolve({ exitCode: code ?? 1, output });
      });
      const onAbort = () => {
        kill();
        // A child forked while the group was being killed can slip past: keep killing until closed.
        killer = setInterval(kill, 250);
      };
      signal.addEventListener("abort", onAbort, { once: true });
      if (command.input !== undefined) child.stdin.end(command.input);
      else child.stdin.end();
    });
  }
}
