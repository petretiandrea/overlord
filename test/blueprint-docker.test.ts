import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { run } from "@overlord/core";
import type { EnvironmentSpec } from "@overlord/core/application";
import { blueprintCreateArguments, DockerExecutionBackend } from "@overlord/docker";
import { prepareBlueprintImages } from "../src/images.js";

test(
  "a blueprint builds a real image whose cache volume is writable by the non-root user and shared",
  { skip: process.env.OVERLORD_V2_DOCKER_TEST !== "1", timeout: 600000 },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "overlord-blueprint-"));
    const path = join(root, "repo");
    await mkdir(path);
    await chmod(path, 0o777);
    const location = await realpath(path);
    const blueprint = {
      base: "node:22",
      initialize: ["echo tool-installed > /usr/local/share/blueprint-marker"],
      env: { BLUEPRINT_FLAG: "on" },
      cache: true,
    };
    const docker = (args: string[], signal: AbortSignal) => run("docker", args, { signal });
    const images = await prepareBlueprintImages(
      { demo: blueprint },
      [{ backend: "docker", configuration: { blueprint: "demo" } }],
      docker,
    );
    const owner = `blueprint-${randomUUID()}`;
    const backend = new DockerExecutionBackend(owner, root, undefined, {
      blueprint: (name) =>
        name === "demo"
          ? { image: images.get("demo")!, env: blueprint.env, cache: blueprint.cache }
          : undefined,
    });
    const spec = (): EnvironmentSpec => ({
      instanceId: randomUUID(),
      definition: {
        id: "demo",
        version: 1,
        backend: "docker",
        capabilities: ["exec"],
        configuration: { blueprint: "demo" },
      },
      scope: { kind: "work", key: "work-1", tenantId: "tenant" },
      fingerprint: "bp-v1",
      expiresAt: new Date(Date.now() + 120000).toISOString(),
      workspace: {
        id: "workspace",
        workId: "work-1",
        definitionId: "repo",
        location,
        artifactRef: null,
      } as never,
    });
    const signal = AbortSignal.timeout(120000);
    const exec = (instance: never, script: string) =>
      backend.exec(
        instance,
        { executable: "sh", args: ["-c", script], cwd: "/workspace", environment: {} },
        signal,
      );
    try {
      const first = await backend.provision(spec(), signal);
      const out = await exec(
        first as never,
        "cat /usr/local/share/blueprint-marker; echo $BLUEPRINT_FLAG $NPM_CONFIG_CACHE; echo shared > /cache/proof",
      );
      assert.equal(out.exitCode, 0, out.output);
      assert.match(out.output, /tool-installed/);
      assert.match(out.output, /on \/cache\/npm/);
      await backend.destroy(first, signal);
      // A second environment (another Work) sees what the first one cached.
      const second = await backend.provision(spec(), signal);
      const seen = await exec(second as never, "cat /cache/proof");
      assert.equal(seen.output.trim(), "shared");
    } finally {
      for (const resource of await backend.listManaged(AbortSignal.timeout(30000)))
        await backend.destroy(resource, AbortSignal.timeout(30000));
      const mount = blueprintCreateArguments(owner, "demo", blueprint).find((arg) =>
        arg.startsWith("type=volume"),
      )!;
      await run("docker", ["volume", "rm", "-f", /src=([^,]+)/.exec(mount)![1]], {
        signal: AbortSignal.timeout(30000),
      });
      await rm(root, { recursive: true, force: true });
    }
  },
);
