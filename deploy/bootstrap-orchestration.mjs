import { copyFile, mkdir, readFile, writeFile, chmod } from "node:fs/promises";
import { join, resolve } from "node:path";
import { orchestrationConfigSchema } from "../dist/config/orchestration-config.js";
import { builtinRuntimes } from "../dist/runtimes.js";
import { registryAgentDefinitions } from "../dist/registry-agents.js";
import { SqliteRegistryRepository } from "@overlord/core/adapters/sqlite-registry";
import { SqliteDatabase } from "@overlord/core/adapters/sqlite-database";

// Seed once into writable persistent storage. UI changes survive image rebuilds/restarts.
export async function bootstrapOrchestration(dataDir, seed) {
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const target = join(dataDir, "orchestration.json");
  let exists = false;
  try {
    await readFile(target);
    exists = true;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (!exists) {
    const database = new SqliteDatabase(join(dataDir, "execution.db"));
    const registry = new SqliteRegistryRepository(database, builtinRuntimes);
    let settings;
    try {
      const raw = JSON.parse(await readFile(seed, "utf8"));
      if (raw.agents?.length) throw new Error("Manage agents through canonical catalog");
      registry.ensureDefaultAgent();
      const agents = registryAgentDefinitions(registry);
      settings = orchestrationConfigSchema.parse({ ...raw, agents });
    } finally {
      database.close();
    }
    try {
      await writeFile(target, `${JSON.stringify({ ...settings, agents: [] }, null, 2)}\n`, {
        flag: "wx",
        mode: 0o600,
      });
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  await bootstrapOrchestration(
    process.env.OVERLORD_DATA_DIR ?? "/overlord/data",
    process.env.OVERLORD_ORCHESTRATION_SEED ?? "/etc/overlord/orchestration.json",
  );
  if (process.env.OVERLORD_SSH_KEY_SOURCE) {
    const target = "/run/overlord-ssh-private/id_ed25519";
    if (process.env.OVERLORD_SSH_KEY !== target) throw new Error("Invalid private SSH key target");
    await mkdir("/run/overlord-ssh-private", { recursive: true, mode: 0o700 });
    await copyFile(process.env.OVERLORD_SSH_KEY_SOURCE, target);
    await chmod(target, 0o600);
  }
}
