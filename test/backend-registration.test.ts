import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { BackendContext, BackendPlugin } from "@overlord/core/application";
import { builtinBackends } from "../src/backend-plugins.js";
import { composeBackends } from "../src/compose-backends.js";
import { backendSwitches } from "../src/config/orchestration-config.js";
import { FakeBackend, FakeWorkspaces } from "./fixtures/environments.js";

async function context(env: Record<string, string> = {}): Promise<BackendContext> {
  const dataDir = await mkdtemp(join(tmpdir(), "overlord-backends-"));
  return {
    owner: "owner",
    dataDir,
    workspaceRoot: join(dataDir, "v2-workspaces"),
    bundledImage: { tag: "base:test", directory: dataDir },
    allowNetworkEgress: () => false,
    env: (name) => env[name],
  };
}

const workspaces = new FakeWorkspaces();
const parrot: BackendPlugin<{ cage: string }> = {
  id: "parrot",
  label: "Use the parrot",
  configFile: "parrot.json",
  configSchema: {
    parse(raw) {
      const { cage } = raw as { cage?: unknown };
      if (typeof cage !== "string") throw new Error("parrot.json: cage is required");
      return { cage };
    },
  },
  create: ({ cage }) => ({
    backend: new FakeBackend(cage),
    workspaceProvider: "parrot",
    workspaces,
    toolchainVariants: { agentImage: "parrot:latest" },
  }),
};

test("a registered backend is composed from its file, with its provider, without further code", async () => {
  const ctx = await context();
  const plugins = [...builtinBackends, parrot];
  const compose = (enabled = true) => composeBackends(plugins, ctx, () => enabled);
  try {
    const without = await compose();
    assert.deepEqual([...without.backends.keys()], ["docker"], "no file, no backend");
    assert.deepEqual([...without.workspaces.keys()], ["directory"]);

    await writeFile(join(ctx.dataDir, "parrot.json"), JSON.stringify({ cage: "gold" }));
    const composed = await compose();
    assert.deepEqual([...composed.backends.keys()], ["docker", "parrot"]);
    assert.equal(composed.workspaces.get("parrot"), workspaces);
    assert.equal(composed.catalog.workspaceProviderOf("docker"), "directory");
    assert.equal(composed.catalog.workspaceProviderOf("parrot"), "parrot");
    assert.equal(composed.catalog.get("parrot")?.toolchainVariants?.agentImage, "parrot:latest");
    assert.ok(composed.catalog.imagesOf("docker"));

    const off = await compose(false);
    assert.equal(off.backends.size + off.catalog.list().length, 0);
    assert.deepEqual([...off.workspaces.keys()], ["directory"], "retention still needs folders");
  } finally {
    await rm(ctx.dataDir, { recursive: true, force: true });
  }
});

test("a wrong configuration stops the start, even for a backend switched off", async () => {
  const ctx = await context();
  const remote = await context({ OVERLORD_RUNTIME_MODE: "remote" });
  try {
    await writeFile(join(ctx.dataDir, "parrot.json"), "{}");
    await assert.rejects(() => composeBackends([parrot], ctx, () => false), /cage is required/);
    await assert.rejects(
      () => composeBackends(builtinBackends, remote, () => false),
      /DOCKER_TLS_VERIFY=1/,
    );
  } finally {
    await rm(ctx.dataDir, { recursive: true, force: true });
    await rm(remote.dataDir, { recursive: true, force: true });
  }
});

test("every registered backend has a switch, on unless turned off", () => {
  const switches = backendSwitches(["docker", "parrot"]);
  const on = { enabled: true };
  assert.deepEqual(switches.parse(undefined), { docker: on, parrot: on });
  // Settings saved before a backend was registered still load.
  assert.deepEqual(switches.parse({ docker: { enabled: false } }), {
    docker: { enabled: false },
    parrot: on,
  });
  assert.equal(switches.safeParse({ unknown: on }).success, false);
});
