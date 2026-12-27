import { builtinRuntimes } from "../src/runtimes.js";
import assert from "node:assert/strict";
import test from "node:test";
import type { ReadinessCheck } from "@overlord/core/domain";
import { BackendCatalog } from "../src/backend-catalog.js";
import { spawnCheck, type SpawnCheckDeps } from "../src/spawn-check.js";

const capabilities = {
  exec: true,
  blueprint: "unsupported" as const,
  persistentVolume: true,
  cancellation: true,
};
const problem: ReadinessCheck = {
  id: "shared-filesystem",
  label: "Shared filesystem",
  status: "problem",
  detail: "The worker cannot see the Overlord data.",
  fix: "Mount the same paths on the worker.",
};
const signal = () => AbortSignal.timeout(5000);

function catalogWith(preflight?: () => Promise<ReadinessCheck[]>) {
  return new BackendCatalog([
    { key: "compute-x", capabilities, workspaceProvider: "directory", preflight },
  ]);
}
const deps = (backends: BackendCatalog): SpawnCheckDeps => ({
  backends,
  environment: (id) => ({ id, backend: "compute-x", configuration: {} }),
  agents: () => [{ id: "a", name: "A", enabled: true, provider: "claude" }],
  execution: () => ({
    allowedCredentials: ["claude.login", "github.write", "repository.write"],
    allowedActions: ["github.cli"],
  }),
  runtimes: builtinRuntimes,
  loggedIn: async () => true,
  githubConfigured: () => true,
});

test("a preflight with problems is logged and shown in the spawn check, without throwing", async () => {
  const catalog = catalogWith(async () => [problem]);
  const logged: string[] = [];
  await catalog.runPreflights(signal(), (line) => logged.push(line));
  assert.equal(logged.length, 1);
  assert.match(logged[0]!, /compute-x.*Shared filesystem/);
  const result = await spawnCheck(deps(catalog), { environmentId: "env" }, signal());
  assert.equal(result.ready, false);
  assert.deepEqual(
    result.checks.find((check) => check.id === "shared-filesystem"),
    problem,
  );
});

test("a preflight that throws becomes a problem instead of stopping the controller", async () => {
  const catalog = catalogWith(async () => {
    throw new Error("boom");
  });
  const logged: string[] = [];
  await catalog.runPreflights(signal(), (line) => logged.push(line));
  assert.equal(logged.length, 1);
  const result = await spawnCheck(deps(catalog), { environmentId: "env" }, signal());
  assert.ok(result.checks.some((check) => check.status === "problem" && /boom/.test(check.detail)));
});

test("a backend without preflight, or with a clean one, adds nothing and logs nothing", async () => {
  const clean: ReadinessCheck = { id: "fs", label: "FS", status: "ok", detail: "ok" };
  for (const catalog of [catalogWith(), catalogWith(async () => [clean])]) {
    const logged: string[] = [];
    await catalog.runPreflights(signal(), (line) => logged.push(line));
    assert.deepEqual(logged, []);
    const result = await spawnCheck(deps(catalog), { environmentId: "env" }, signal());
    assert.equal(result.ready, true);
  }
});
