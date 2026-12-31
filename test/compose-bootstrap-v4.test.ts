import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, writeFile, rm, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { bootstrapOrchestration } from "../deploy/bootstrap-orchestration.mjs";
import { orchestrationConfigSchema } from "../src/config/orchestration-config.js";
test("Compose seeds fresh configuration once; preserves edits without importing anything", async () => {
  const directory = await mkdtemp(join(tmpdir(), "overlord-bootstrap-"));
  try {
    const seed = resolve("deploy/orchestration.json");
    await bootstrapOrchestration(directory, seed);
    const path = join(directory, "orchestration.json");
    const settings = orchestrationConfigSchema.parse(JSON.parse(await readFile(path, "utf8")));
    assert.equal(settings.execution.enabled, true);
    assert.deepEqual(settings.agents, []);
    assert.deepEqual(settings.profiles, []);
    assert.deepEqual(settings.intakeRules, []);
    assert.equal(settings.workspaces[0].provider, "directory");
    settings.revision = 7;
    await writeFile(path, JSON.stringify(settings));
    await bootstrapOrchestration(directory, seed);
    assert.equal(JSON.parse(await readFile(path, "utf8")).revision, 7);
    const invalid = join(directory, "invalid.json");
    await writeFile(invalid, "{}");
    const empty = join(directory, "empty");
    await mkdir(empty);
    await assert.rejects(bootstrapOrchestration(empty, invalid));
    await assert.rejects(readFile(join(empty, "orchestration.json")), { code: "ENOENT" });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
