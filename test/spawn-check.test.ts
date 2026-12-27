import { builtinRuntimes } from "../src/runtimes.js";
import assert from "node:assert/strict";
import test from "node:test";
import type { EnvironmentImages, ImageStatus } from "@overlord/core/application";
import { DockerExecutionBackend } from "../packages/docker/src/execution-backend.js";
import { BackendCatalog } from "../src/backend-catalog.js";
import { spawnCheck, type SpawnCheckDeps } from "../src/spawn-check.js";

const blueprint = {
  base: "base:1",
  initialize: [],
  setup: [],
  verify: [],
  timeoutMs: 1,
  env: {},
  cache: true,
};
const signal = () => AbortSignal.timeout(5000);

const fakeImages = (
  check: EnvironmentImages["check"] = async () => ({ state: "ready", missing: [] }),
  prepare: EnvironmentImages["prepare"] = async () => {},
): EnvironmentImages => ({ check, prepare });
const catalog = (images?: EnvironmentImages) =>
  new BackendCatalog([
    {
      key: "docker",
      capabilities: {
        exec: true,
        blueprint: "required",
        persistentVolume: true,
        cancellation: true,
      },
      workspaceProvider: "directory",
      ...(images ? { images } : {}),
    },
  ]);

function deps(overrides: Partial<SpawnCheckDeps> = {}): SpawnCheckDeps {
  return {
    backends: new BackendCatalog([
      {
        key: "docker",
        capabilities: {
          exec: true,
          blueprint: "required",
          persistentVolume: true,
          cancellation: true,
        },
        workspaceProvider: "directory",
        images: fakeImages(),
      },
    ]),
    environment: (id) =>
      id === "env"
        ? { id, backend: "docker", blueprint, configuration: { user: "1000:1000" } }
        : null,
    agents: () => [{ id: "a", name: "A", enabled: true, provider: "claude" }],
    execution: () => ({
      allowedCredentials: ["claude.login", "github.write", "repository.write"],
      allowedActions: ["github.cli"],
    }),
    runtimes: builtinRuntimes,
    loggedIn: async () => true,
    githubConfigured: () => true,
    ...overrides,
  };
}
const find = (result: { checks: { id: string; status: string }[] }, id: string) =>
  result.checks.filter((check) => check.id === id);

test("a fully configured spawn is ready and reports every check as ok", async () => {
  const result = await spawnCheck(deps(), { environmentId: "env" }, signal());
  assert.equal(result.ready, true);
  assert.ok(
    result.checks.every((check) => check.status === "ok"),
    JSON.stringify(result.checks),
  );
});

test("every problem comes out together, in one pass", async () => {
  const result = await spawnCheck(
    deps({
      environment: (id) => ({
        id,
        backend: "docker",
        configuration: { image: "x", privileged: true },
      }),
      execution: () => ({ allowedCredentials: [], allowedActions: [] }),
      loggedIn: async () => false,
      githubConfigured: () => false,
    }),
    { environmentId: "env" },
    signal(),
  );
  assert.equal(result.ready, false);
  assert.equal(find(result, "environment")[0].status, "problem");
  assert.equal(find(result, "allowed-claude")[0].status, "problem");
  assert.equal(find(result, "login-claude")[0].status, "problem");
  // GitHub is optional: a gap warns but does not block on its own.
  assert.equal(find(result, "github")[0].status, "warning");
});

test("an unknown environment or agent is reported, not thrown", async () => {
  const missingEnvironment = await spawnCheck(deps(), { environmentId: "nope" }, signal());
  assert.equal(missingEnvironment.ready, false);
  const missingAgent = await spawnCheck(
    deps(),
    { environmentId: "env", agentId: "ghost" },
    signal(),
  );
  assert.equal(find(missingAgent, "agent")[0].status, "problem");
});

test("image states: missing and stale block, missing tools block, building does not", async () => {
  const run = (check: () => Promise<ImageStatus>) =>
    spawnCheck(deps({ backends: catalog(fakeImages(check)) }), { environmentId: "env" }, signal());
  assert.equal((await run(async () => ({ state: "missing", missing: [] }))).ready, false);
  assert.equal((await run(async () => ({ state: "stale", missing: [] }))).ready, false);
  const tools = await run(async () => ({ state: "ready", missing: ["claude"] }));
  assert.equal(tools.ready, false);
  assert.match(
    find(tools, "image").length ? tools.checks.find((c) => c.id === "image")!.detail : "",
    /claude/,
  );
  const building = await run(async () => ({ state: "building", missing: [] }));
  assert.equal(building.ready, true);
  assert.equal(find(building, "image")[0].status, "building");
});

test("the tools probed are git, gh, node and the runtime of the agents in use", async () => {
  let probed: string[] = [];
  await spawnCheck(
    deps({
      agents: () => [
        { id: "a", name: "A", enabled: true, provider: "claude" },
        { id: "b", name: "B", enabled: true, provider: "codex" },
        { id: "c", name: "C", enabled: false, provider: "codex" },
      ],
      backends: catalog(
        fakeImages(async (_blueprint, tools) => {
          probed = [...tools];
          return { state: "ready", missing: [] };
        }),
      ),
    }),
    { environmentId: "env" },
    signal(),
  );
  assert.deepEqual(probed, ["git", "gh", "node", "claude", "codex"]);
});

test("a backend without an image port skips the image check", async () => {
  const result = await spawnCheck(
    deps({ backends: catalog() }),
    { environmentId: "env" },
    signal(),
  );
  assert.equal(result.ready, true);
  assert.equal(find(result, "image").length, 0);
});

test("build starts the preparation in the background only when the image is missing or stale", async () => {
  const prepared: unknown[] = [];
  const images = (state: ImageStatus["state"]) =>
    fakeImages(
      async () => ({ state, missing: [] }),
      async (bp, _signal, options) => {
        prepared.push([bp, options]);
      },
    );
  const run = (state: ImageStatus["state"]) =>
    spawnCheck(
      deps({ backends: catalog(images(state)) }),
      { environmentId: "env", build: true },
      signal(),
    );
  const missing = await run("missing");
  assert.equal(find(missing, "image")[0].status, "building");
  assert.equal(prepared.length, 1);
  await run("ready");
  assert.equal(prepared.length, 1);
});

test("checkImage is read-only: it never builds and reports what is missing", async () => {
  const calls: string[][] = [];
  const answer = (opts: { tag?: string; base?: string; probe?: string; probeExit?: number }) =>
    new DockerExecutionBackend("owner", "unused", async (args) => {
      calls.push(args);
      if (args[0] === "image" && args.includes("{{.Id}}"))
        return opts.base ? { exitCode: 0, output: opts.base } : { exitCode: 1, output: "" };
      if (args[0] === "image")
        return opts.tag === undefined
          ? { exitCode: 1, output: "" }
          : { exitCode: 0, output: opts.tag };
      if (args[0] === "run") return { exitCode: opts.probeExit ?? 0, output: opts.probe ?? "" };
      throw new Error("must not build or create: " + args[0]);
    });
  const tools = ["git", "claude"];
  assert.equal((await answer({}).checkImage(blueprint, tools, signal())).state, "missing");
  assert.equal(
    (await answer({ tag: "old", base: "new" }).checkImage(blueprint, tools, signal())).state,
    "stale",
  );
  const ready = await answer({ tag: "new", base: "new", probe: "claude\n" }).checkImage(
    blueprint,
    tools,
    signal(),
  );
  assert.deepEqual(ready, { state: "ready", missing: ["claude"] });
  const failed = await answer({ tag: "new", base: "new", probeExit: 1 }).checkImage(
    blueprint,
    tools,
    signal(),
  );
  assert.deepEqual(failed.missing, tools, "a probe that cannot run counts everything as missing");
});

test("the Docker backend accepts only user in configuration", () => {
  const backend = new DockerExecutionBackend("owner", "/root");
  const definition = { id: "d", version: 1, backend: "docker", capabilities: ["exec" as const] };
  assert.deepEqual(
    backend.validateDefinition({ ...definition, configuration: { user: "1000:1000" } }),
    [],
  );
  const problems = backend.validateDefinition({
    ...definition,
    configuration: { image: "node:24", user: "1000:1000" },
  });
  assert.equal(problems.length, 1);
  assert.match(problems[0]!, /image/);
});
