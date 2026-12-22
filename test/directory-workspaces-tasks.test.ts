import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DirectoryWorkspaces } from "@overlord/core/adapters/directory-workspaces";
import { IngestEvent } from "@overlord/core/application";
import { config, event, MemoryIngestionRepository } from "./fixtures/orchestration.js";

test("each Task gets its own workspace directory, separate from the Work's and from other Tasks'", async () => {
  const root = await mkdtemp(join(tmpdir(), "overlord-dirws-"));
  const signal = AbortSignal.timeout(20000);
  try {
    const settings = config();
    settings.workspaces[0].provider = "directory";
    const repository = new MemoryIngestionRepository();
    new IngestEvent(repository, settings, () => "work").execute(event());
    const work = repository.works[0];
    const manager = new DirectoryWorkspaces(join(root, "ws"), join(root, "archive"));
    const own = await manager.materialize(work, work.route.workspace, signal);
    const api = await manager.materialize(work, work.route.workspace, signal, "api");
    const db = await manager.materialize(work, work.route.workspace, signal, "db");
    assert.deepEqual([own.taskId, api.taskId, db.taskId], [undefined, "api", "db"]);
    assert.equal(new Set([own.id, api.id, db.id]).size, 3);
    assert.equal(new Set([own.location, api.location, db.location]).size, 3);
    assert.equal((await readdir(join(root, "ws"))).length, 3);

    await writeFile(join(api.location, "a.txt"), "api");
    await assert.rejects(readFile(join(db.location, "a.txt")), /ENOENT/);

    // Asking again for the same Task returns the same workspace, not a new one.
    const again = await manager.materialize(work, work.route.workspace, signal, "api");
    assert.equal(again.id, api.id);
    assert.equal((await readdir(join(root, "ws"))).length, 3);
    await manager.restore(work, api, signal);

    // A workspace cannot be restored as another Task's.
    await assert.rejects(
      manager.restore(work, { ...api, taskId: "db" }, signal),
      /ownership\/location mismatch/,
    );
    await assert.rejects(
      manager.restore(work, { ...api, taskId: undefined }, signal),
      /ownership\/location mismatch/,
    );

    // Archiving a Task's workspace leaves the others in place.
    const archived = await manager.archive!(work, api, signal);
    assert.equal(archived.state, "archived");
    assert.equal(archived.taskId, "api");
    assert.equal((await readdir(join(root, "ws"))).length, 2);
    assert.equal((await readdir(join(root, "archive"))).length, 1);
    await manager.restore(work, archived, signal);
    assert.equal((await readdir(join(root, "ws"))).length, 3);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
