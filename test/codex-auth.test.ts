import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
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

test("global skills sync into Codex home and managed removals propagate", async () => {
  const root = await mkdtemp(join(tmpdir(), "overlord-skills-"));
  try {
    const auth = join(root, "auth.json");
    const data = join(root, "data");
    const skill = join(data, "skills", "review-code");
    await writeFile(auth, "test-login");
    await mkdir(skill, { recursive: true });
    await writeFile(join(skill, "SKILL.md"), "review instructions");
    await writeFile(join(skill, ".overlord-managed"), "");
    const credentials = new CodexChatGptCredentials(data, auth);
    const mount = await credentials.prepare();
    assert.equal(mount.skillsSource, join(data, "skills"));
    const installed = join(mount.source, "skills", "review-code", "SKILL.md");
    assert.equal(await readFile(installed, "utf8"), "review instructions");
    await rm(skill, { recursive: true });
    await credentials.prepare();
    await assert.rejects(readFile(installed, "utf8"), /ENOENT/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
