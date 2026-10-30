import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CodexChatGptCredentials } from "@overlord/codex";

test("copies Codex login into private shared home and reuses refreshed session", async () => {
  const root = await mkdtemp(join(tmpdir(), "overlord-auth-"));
  const source = join(root, "auth.json");
  try {
    await writeFile(source, "original", { mode: 0o600 });
    const credentials = new CodexChatGptCredentials(join(root, "data"), source);
    const mount = await credentials.prepare();
    const destination = join(mount.source, "auth.json");
    assert.equal(mount.target, "/overlord/codex-home");
    assert.equal(await readFile(destination, "utf8"), "original");
    if (process.platform !== "win32") assert.equal((await stat(destination)).mode & 0o777, 0o600);
    await writeFile(destination, "refreshed");
    await credentials.prepare();
    assert.equal(await readFile(destination, "utf8"), "refreshed");
    assert.equal(await readFile(source, "utf8"), "original");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("missing host login gives actionable error", async () => {
  const root = await mkdtemp(join(tmpdir(), "overlord-auth-"));
  try {
    const credentials = new CodexChatGptCredentials(join(root, "data"), join(root, "missing.json"));
    await assert.rejects(() => credentials.prepare(), /Run `npm run auth -- setup` first/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
