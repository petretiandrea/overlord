import { onDatabase } from "./fixtures/sqlite.js";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SqliteProfileRepository } from "@overlord/core/adapters/sqlite-profiles";
import { ensureGeneralTeam, GENERAL_TEAM_ID } from "../src/default-team.js";

async function repository() {
  const directory = await mkdtemp(join(tmpdir(), "overlord-team-"));
  return {
    directory,
    store: onDatabase(join(directory, "profiles.db"), (db) => new SqliteProfileRepository(db)),
  };
}

test("a Team of the general agent alone is created once, and the owner's changes are kept", async () => {
  const { directory, store } = await repository();
  try {
    assert.equal(ensureGeneralTeam(store, []), null, "no environment to point at yet");
    assert.equal(store.listProfiles().length, 0);

    const created = ensureGeneralTeam(store, [{ id: "codex-default" }, { id: "other" }]);
    assert.equal(created?.id, GENERAL_TEAM_ID);
    assert.equal(created?.coordinator, "default");
    assert.equal(created?.defaultEnvironment, "codex-default");
    assert.deepEqual(created?.allowedAgents, []);

    // Another start does not add a version, and an edited Team stays as the owner left it.
    assert.equal(ensureGeneralTeam(store, [{ id: "codex-default" }]), null);
    store.saveProfile({ ...created!, name: "Everything else", defaultEnvironment: "other" });
    assert.equal(ensureGeneralTeam(store, [{ id: "codex-default" }]), null);
    const current = store.getProfile(GENERAL_TEAM_ID);
    assert.equal(current?.version, 2);
    assert.equal(current?.name, "Everything else");
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});
