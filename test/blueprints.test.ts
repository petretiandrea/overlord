import assert from "node:assert/strict";
import test from "node:test";
import { InvalidEnvironmentDefinition, type EnvironmentBlueprint } from "@overlord/core/domain";
import {
  blueprintCreateArguments,
  blueprintDockerfile,
  blueprintTag,
  DockerExecutionBackend,
} from "@overlord/docker";

const python: EnvironmentBlueprint = {
  base: "python:3.13-slim",
  initialize: ["apt-get update && apt-get install -y git", "pip install uv"],
  setup: [],
  verify: [],
  timeoutMs: 600000,
  env: { PYTHONUNBUFFERED: "1" },
  cache: true,
};

test("the image is content-addressed: only base and initialize change the tag", () => {
  assert.match(
    blueprintDockerfile(python),
    /^FROM python:3\.13-slim\nUSER root\nRUN mkdir -p \/cache/,
  );
  assert.match(blueprintDockerfile(python), /RUN \["sh","-c","pip install uv"\]/);
  const tag = blueprintTag(python);
  assert.match(tag, /^overlord-blueprint:[0-9a-f]{12}$/);
  assert.notEqual(tag, blueprintTag({ ...python, initialize: ["pip install poetry"] }));
  const runtimeOnly = {
    ...python,
    env: { OTHER: "x" },
    cache: false,
    verify: ["pytest"],
    setup: ["uv sync"],
  };
  assert.equal(
    blueprintTag(runtimeOnly),
    tag,
    "env, cache, setup and verify do not require a new image",
  );
});

function backend(
  options: {
    exists?: () => string | null;
    fail?: boolean;
    /** Id of the base image as it is now (absent: base is not a local image). */
    baseId?: string;
    /** Base id recorded on the derived image when it was built. */
    builtOn?: string;
  } = {},
) {
  const calls: { args: string[]; input?: string }[] = [];
  const docker = new DockerExecutionBackend("owner", "unused", async (args, _signal, input) => {
    calls.push({ args, input });
    if (args[0] === "image" && args.includes("{{.Id}}"))
      return options.baseId
        ? { exitCode: 0, output: options.baseId + "\n" }
        : { exitCode: 1, output: "" };
    if (args[0] === "image") {
      const created = options.exists?.() ?? null;
      return created
        ? { exitCode: 0, output: `${created} ${options.builtOn ?? ""}\n` }
        : { exitCode: 1, output: "" };
    }
    return { exitCode: options.fail ? 1 : 0, output: "" };
  });
  return { docker, calls, builds: () => calls.filter((c) => c.args[0] === "build") };
}
const signal = () => AbortSignal.timeout(5000);

test("prepareImage builds when missing, reuses a fresh image and refreshes a stale one", async () => {
  const now = Date.parse("2026-11-20T00:00:00Z");
  const missing = backend();
  await missing.docker.prepareImage(python, signal());
  assert.equal(missing.builds().length, 1);
  const build = missing.builds()[0];
  assert.deepEqual(build.args.slice(-3), ["-t", blueprintTag(python), "-"]);
  assert.ok(!build.args.includes("--pull"), "a first build needs no re-pull");
  assert.equal(build.input, blueprintDockerfile(python), "Dockerfile travels on stdin");

  const fresh = backend({ exists: () => "2026-11-19T00:00:00Z" });
  await fresh.docker.prepareImage(python, signal(), { refresh: true, now });
  assert.equal(fresh.builds().length, 0);

  const stale = backend({ exists: () => "2026-10-01T00:00:00Z" });
  await stale.docker.prepareImage(python, signal(), { refresh: true, now });
  assert.ok(stale.builds()[0].args.includes("--pull"));
  // Without refresh (a normal allocation) an old image is still used as is.
  const used = backend({ exists: () => "2026-10-01T00:00:00Z" });
  await used.docker.prepareImage(python, signal(), { now });
  assert.equal(used.builds().length, 0);

  await assert.rejects(
    backend({ fail: true }).docker.prepareImage(python, signal()),
    /image build failed/,
  );
});

test("prepareImage rebuilds when the base image changed since the derived one was built", async () => {
  const same = backend({
    exists: () => "2026-11-19T00:00:00Z",
    baseId: "sha256:new",
    builtOn: "sha256:new",
  });
  await same.docker.prepareImage(python, signal());
  assert.equal(same.builds().length, 0);

  const changed = backend({
    exists: () => "2026-11-19T00:00:00Z",
    baseId: "sha256:new",
    builtOn: "sha256:old",
  });
  await changed.docker.prepareImage(python, signal());
  assert.equal(changed.builds().length, 1);
  const args = changed.builds()[0].args;
  assert.ok(!args.includes("--pull"), "the base is local: no registry pull");
  assert.deepEqual(args.slice(args.indexOf("--label"), args.indexOf("--label") + 2), [
    "--label",
    "overlord.base=sha256:new",
  ]);

  // An image built before this check carries no label: it is rebuilt once, then recorded.
  const unlabeled = backend({ exists: () => "2026-11-19T00:00:00Z", baseId: "sha256:new" });
  await unlabeled.docker.prepareImage(python, signal());
  assert.equal(unlabeled.builds().length, 1);
});

test("concurrent allocations share one build and a caller timeout does not cancel it", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let builds = 0;
  const docker = new DockerExecutionBackend("owner", "unused", async (args) => {
    if (args[0] === "image") return { exitCode: 1, output: "" };
    builds++;
    await gate;
    return { exitCode: 0, output: "" };
  });
  const impatient = new AbortController();
  setTimeout(() => impatient.abort(), 50);
  const first = docker.prepareImage(python, impatient.signal);
  const second = docker.prepareImage(python, signal());
  await assert.rejects(first);
  release();
  await second;
  assert.equal(builds, 1, "single flight: the slow build outlived the first caller");
});

test("docker environments are defined by their blueprint only", () => {
  const docker = new DockerExecutionBackend("owner", "unused", async () => {
    throw new Error("Must not call Docker");
  });
  const definition = (extra: Record<string, unknown>) =>
    ({
      id: "e",
      version: 1,
      backend: "docker",
      capabilities: ["exec"],
      configuration: {},
      ...extra,
    }) as never;
  const key = JSON.parse(docker.configurationKey(definition({ blueprint: python })));
  assert.equal(key.image, blueprintTag(python));
  assert.throws(() => docker.configurationKey(definition({})), /requires a blueprint/);
  // The console tells the owner to fix the environment because of the type, not the wording.
  assert.throws(() => docker.configurationKey(definition({})), InvalidEnvironmentDefinition);
  assert.throws(
    () => docker.configurationKey(definition({ configuration: { privileged: true } })),
    InvalidEnvironmentDefinition,
  );
  // Legacy image-based settings are dead keys: ignored when a blueprint exists, never a way to
  // choose the image, and not enough on their own.
  assert.equal(
    JSON.parse(
      docker.configurationKey(
        definition({ blueprint: python, configuration: { image: "node:24", user: "1000:1000" } }),
      ),
    ).image,
    blueprintTag(python),
  );
  assert.throws(
    () => docker.configurationKey(definition({ configuration: { image: "node:24" } })),
    /requires a blueprint/,
  );

  const args = blueprintCreateArguments("owner", python);
  assert.ok(args.includes("PYTHONUNBUFFERED=1"));
  assert.ok(args.includes("PIP_CACHE_DIR=/cache/pip"));
  assert.match(
    args[args.indexOf("--mount") + 1],
    /^type=volume,src=overlord-cache-[0-9a-f]{16},dst=\/cache$/,
  );
  assert.deepEqual(blueprintCreateArguments("owner", { ...python, env: {}, cache: false }), []);
});

test("an old image on a local-only base is rebuilt without pulling a base the registry lacks", async () => {
  const now = Date.parse("2026-11-28T00:00:00Z");
  const local = backend({
    exists: () => "2026-11-20T00:00:00Z",
    baseId: "sha256:local",
    builtOn: "sha256:local",
  });
  await local.docker.prepareImage(python, signal(), { refresh: true, now });
  assert.equal(local.builds().length, 1);
  assert.ok(!local.builds()[0].args.includes("--pull"), "the local base is not in any registry");
  assert.ok(local.builds()[0].args.includes("--no-cache"), "layers are refreshed instead");

  // A base the daemon does not hold is a registry image: it is pulled again.
  const registry = backend({ exists: () => "2026-11-20T00:00:00Z" });
  await registry.docker.prepareImage(python, signal(), { refresh: true, now });
  assert.ok(registry.builds()[0].args.includes("--pull"));
});
