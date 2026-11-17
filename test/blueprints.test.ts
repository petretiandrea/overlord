import assert from "node:assert/strict";
import test from "node:test";
import { blueprintCreateArguments, DockerExecutionBackend } from "@overlord/docker";
import { blueprintDockerfile, blueprintTag, prepareBlueprintImages } from "../src/images.js";

const python = {
  base: "python:3.13-slim",
  initialize: ["apt-get update && apt-get install -y git", "pip install uv"],
  env: { PYTHONUNBUFFERED: "1" },
  cache: true,
};

test("blueprint image is content-addressed and built only when missing or stale", async () => {
  assert.match(
    blueprintDockerfile(python),
    /^FROM python:3\.13-slim\nUSER root\nRUN mkdir -p \/cache/,
  );
  assert.match(blueprintDockerfile(python), /RUN \["sh","-c","pip install uv"\]/);
  const tag = blueprintTag(python);
  assert.equal(tag, blueprintTag({ ...python }));
  assert.notEqual(tag, blueprintTag({ ...python, initialize: ["pip install poetry"] }));
  assert.equal(
    blueprintTag({ ...python, env: { OTHER: "x" }, cache: false }),
    tag,
    "env is runtime-only",
  );

  const environments = [
    { backend: "docker", configuration: { blueprint: "python" } },
    { backend: "docker", configuration: { image: "node:24" } },
    { backend: "ssh", configuration: { blueprint: "ignored" } },
  ];
  const calls: string[][] = [];
  let created = "";
  const command = async (args: string[]) => {
    calls.push(args);
    if (args[0] === "image") return { exitCode: created ? 0 : 1, output: created };
    return { exitCode: 0, output: "" };
  };
  const now = Date.parse("2026-11-20T00:00:00Z");

  const first = await prepareBlueprintImages({ python }, environments, command, now);
  assert.equal(first.get("python"), tag);
  assert.equal(first.size, 1, "only blueprints used by docker environments");
  assert.equal(calls.filter((c) => c[0] === "build").length, 1);
  assert.ok(
    !calls.find((c) => c[0] === "build")!.includes("--pull"),
    "first build needs no re-pull",
  );

  calls.length = 0;
  created = "2026-11-19T00:00:00Z";
  await prepareBlueprintImages({ python }, environments, command, now);
  assert.equal(calls.filter((c) => c[0] === "build").length, 0, "fresh image is reused");

  calls.length = 0;
  created = "2026-10-01T00:00:00Z";
  await prepareBlueprintImages({ python }, environments, command, now);
  assert.ok(calls.find((c) => c[0] === "build")!.includes("--pull"), "stale image is rebuilt");

  await assert.rejects(
    prepareBlueprintImages({}, environments, command, now),
    /unknown blueprint "python"/,
  );
  await assert.rejects(
    prepareBlueprintImages({ python }, environments, async (args) => ({
      exitCode: args[0] === "build" ? 1 : 1,
    })),
    /image build failed/,
  );
});

test("docker backend resolves blueprints and mounts the cache volume", async () => {
  const backend = new DockerExecutionBackend(
    "owner",
    "unused",
    async () => {
      throw new Error("Must not call Docker");
    },
    {
      blueprint: (name) =>
        name === "python"
          ? { image: "overlord-blueprint:abc", env: python.env, cache: true }
          : undefined,
    },
  );
  const definition = (configuration: Record<string, string>) => ({
    id: "e",
    version: 1,
    backend: "docker",
    capabilities: ["exec"],
    configuration,
  });
  const key = JSON.parse(backend.configurationKey(definition({ blueprint: "python" }) as never));
  assert.equal(key.image, "overlord-blueprint:abc");
  assert.equal(key.blueprint.name, "python");
  assert.throws(
    () => backend.configurationKey(definition({ blueprint: "nope" }) as never),
    /not defined/,
  );
  assert.throws(
    () => backend.configurationKey(definition({ blueprint: "python", image: "node:24" }) as never),
    /either image or blueprint/,
  );

  const args = blueprintCreateArguments("owner", "python", python);
  assert.ok(args.includes("PYTHONUNBUFFERED=1"));
  assert.ok(args.includes("PIP_CACHE_DIR=/cache/pip"));
  const mount = args[args.indexOf("--mount") + 1];
  assert.match(mount, /^type=volume,src=overlord-cache-[0-9a-f]{16},dst=\/cache$/);
  assert.deepEqual(
    blueprintCreateArguments("owner", "python", { env: {}, cache: false }),
    [],
    "no cache, no env: nothing is added",
  );
});
