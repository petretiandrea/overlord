import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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

const login = (refresh: string, lastRefresh: string) =>
  JSON.stringify({
    tokens: { access_token: "access-" + refresh, refresh_token: refresh },
    last_refresh: lastRefresh,
  });

async function controller() {
  const root = await mkdtemp(join(tmpdir(), "overlord-auth-"));
  const source = join(root, "auth.json");
  await writeFile(source, login("r1", "2026-01-01T00:00:00Z"));
  const credentials = new CodexChatGptCredentials(join(root, "data"), source);
  const stored = join((await credentials.prepare()).source, "auth.json");
  return { root, credentials, stored };
}

test("write-back keeps the newest valid auth.json atomically and ignores older or invalid ones", async () => {
  const { root, credentials, stored } = await controller();
  try {
    assert.equal(await credentials.writeBack(login("r2", "2026-02-01T00:00:00Z")), "saved");
    assert.equal(await readFile(stored, "utf8"), login("r2", "2026-02-01T00:00:00Z"));
    assert.equal(await credentials.writeBack(login("old", "2026-01-15T00:00:00Z")), "ignored");
    assert.equal(await credentials.writeBack("not json"), "ignored");
    assert.equal(
      await credentials.writeBack(JSON.stringify({ last_refresh: "2027-01-01" })),
      "ignored",
    );
    assert.equal(await readFile(stored, "utf8"), login("r2", "2026-02-01T00:00:00Z"));
    assert.deepEqual((await readdir(dirname(stored))).sort(), ["auth.json"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("every execution gets the controller's copy, not the environment's", async () => {
  const { root, credentials } = await controller();
  try {
    await credentials.writeBack(login("r2", "2026-02-01T00:00:00Z"));
    assert.equal(await credentials.fresh(), login("r2", "2026-02-01T00:00:00Z"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("login required is reported until a new login replaces auth.json", async () => {
  const { root, credentials, stored } = await controller();
  try {
    assert.equal(await credentials.status(), "active");
    await credentials.markLoginRequired();
    assert.equal(await credentials.status(), "login_required");
    await assert.rejects(() => credentials.fresh(), /login required/i);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await writeFile(stored, login("r9", "2026-03-01T00:00:00Z"));
    assert.equal(await credentials.status(), "active");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
