import { memoryStores } from "./fixtures/memory.js";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, writeFile, symlink, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { FileAgentInstructions } from "@overlord/core/adapters/file-instructions";
import { IngestEvent } from "@overlord/core/application";
import { config, event, MemoryIngestionRepository } from "./fixtures/orchestration.js";

test("trusted instructions load within root; traversal, symlink escapes and oversized files fail closed", async () => {
  const directory = await mkdtemp(join(tmpdir(), "overlord-instructions-"));
  const root = join(directory, "instructions");
  const outside = join(directory, "outside");
  await mkdir(root);
  await mkdir(outside);
  try {
    await writeFile(join(root, "developer.md"), "Trusted instructions");
    await writeFile(join(outside, "external.md"), "Outside content");
    await writeFile(join(root, "large.md"), "x".repeat(12001));
    await symlink(outside, join(root, "link"), process.platform === "win32" ? "junction" : "dir");
    const repository = new MemoryIngestionRepository();
    new IngestEvent(memoryStores(repository), config(), randomUUID).execute(event());
    const work = repository.works[0];
    const loader = new FileAgentInstructions(root);
    assert.equal(await loader.load(work, AbortSignal.timeout(5000)), "Trusted instructions");
    for (const ref of ["../outside/external.md", "link/external.md", "large.md", "missing.md"]) {
      const invalid = structuredClone(work);
      invalid.route.agent.instructionsRef = ref;
      await assert.rejects(
        loader.load(invalid, AbortSignal.timeout(5000)),
        /Trusted agent instructions/,
      );
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
