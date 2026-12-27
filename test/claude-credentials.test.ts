import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ClaudeCredentials } from "@overlord/claude";
import { runtimeHttp } from "../src/runtime-http.js";
import { builtinRuntimes, createRuntimes } from "../src/runtimes.js";
import { createOverlordServer } from "../src/server.js";
import { fixture } from "./fixtures/engine.js";

test("a stored Claude credential wins over the environment and is never exposed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "claude-cred-"));
  try {
    const none = new ClaudeCredentials(dir, {});
    assert.deepEqual(await none.status(), {
      configured: false,
      source: null,
      kind: null,
      remedy: null,
    });
    assert.deepEqual(await none.env(), {});

    const environment = new ClaudeCredentials(dir, {
      CLAUDE_CODE_OAUTH_TOKEN: "oauth-env-token-00000000",
    });
    assert.deepEqual(await environment.status(), {
      configured: true,
      source: "environment",
      kind: "oauth",
      remedy: null,
    });
    // ADR 0009: ANTHROPIC_API_KEY is neither read nor passed on.
    const apiKeyOnly = new ClaudeCredentials(dir, {
      ANTHROPIC_API_KEY: "sk-ant-env-key-0000000000",
    });
    const apiKeyStatus = await apiKeyOnly.status();
    assert.equal(apiKeyStatus.configured, false);
    assert.match(apiKeyStatus.remedy ?? "", /CLAUDE_CODE_OAUTH_TOKEN/);
    assert.deepEqual(await apiKeyOnly.env(), {});
    const both = new ClaudeCredentials(dir, {
      CLAUDE_CODE_OAUTH_TOKEN: "oauth-env-token-00000000",
      ANTHROPIC_API_KEY: "sk-ant-env-key-0000000000",
    });
    assert.deepEqual(await both.env(), { CLAUDE_CODE_OAUTH_TOKEN: "oauth-env-token-00000000" });

    await environment.save("oauth", "  sk-ant-oat-stored-token-123456  ");
    assert.deepEqual(await environment.env(), {
      CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat-stored-token-123456",
    });
    assert.equal((await environment.status()).source, "stored");
    if (process.platform !== "win32")
      assert.equal((await stat(join(dir, "claude-credentials.json"))).mode & 0o777, 0o600);
    await assert.rejects(
      environment.save("api_key" as "oauth", "sk-ant-api-key-000000000000"),
      /oauth/,
    );
    await assert.rejects(environment.save("oauth", "short"), /Invalid credential/);
    await assert.rejects(
      environment.save("oauth", "has space in it 0000000000"),
      /Invalid credential/,
    );

    await environment.clear();
    assert.equal((await environment.status()).source, "environment");
    await assert.rejects(readFile(join(dir, "claude-credentials.json")));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the console API reports status without ever returning the secret", async () => {
  const dir = await mkdtemp(join(tmpdir(), "claude-cred-"));
  const inherited = process.env.CLAUDE_CODE_OAUTH_TOKEN;
  delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
  const f = await fixture();
  const server = createOverlordServer(f.store, { apiToken: "t" }, [
    runtimeHttp(createRuntimes(builtinRuntimes, dir)),
  ]);
  await new Promise<void>((resolve) => server.server.listen(0, "127.0.0.1", resolve));
  const address = server.server.address();
  assert.ok(address && typeof address !== "string");
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`http://127.0.0.1:${address.port}${path}`, {
      method,
      headers: { Authorization: "Bearer t", "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: response.status, text: await response.text() };
  };
  const credentials = "/runtimes/claude/credentials";
  const claude = (text: string) =>
    (JSON.parse(text) as { status: { connected: boolean; detail?: string } }).status;
  try {
    const secret = "sk-ant-oat-very-secret-token-1";
    assert.equal((await call("PUT", credentials, {})).status, 400);
    assert.equal((await call("PUT", credentials, { value: "short" })).status, 400);
    assert.equal((await call("PUT", "/runtimes/nope/credentials", { value: secret })).status, 404);
    assert.equal((await call("PUT", "/runtimes/codex/credentials", { value: secret })).status, 400);
    const saved = await call("PUT", credentials, { value: secret });
    assert.equal(saved.status, 200);
    assert.equal(claude(saved.text).connected, true);
    assert.ok(!saved.text.includes(secret));
    assert.ok(!(await call("GET", "/runtimes")).text.includes(secret));
    assert.equal(claude((await call("DELETE", credentials)).text).connected, false);
  } finally {
    await new Promise<void>((resolve) => server.server.close(() => resolve()));
    await server.close();
    if (inherited !== undefined) process.env.CLAUDE_CODE_OAUTH_TOKEN = inherited;
    await rm(dir, { recursive: true, force: true });
  }
});

test("a stored api_key credential from an older version is reported, not ignored in silence", async () => {
  const dir = await mkdtemp(join(tmpdir(), "claude-cred-"));
  try {
    await writeFile(
      join(dir, "claude-credentials.json"),
      JSON.stringify({ kind: "api_key", value: "sk-ant-api-key-000000000000" }),
    );
    const status = await new ClaudeCredentials(dir, {}).status();
    assert.equal(status.configured, false);
    assert.match(status.remedy ?? "", /CLAUDE_CODE_OAUTH_TOKEN/);
    assert.deepEqual(await new ClaudeCredentials(dir, {}).env(), {});
    // An operator token in the environment still works, and then there is nothing to fix.
    const withEnvironment = await new ClaudeCredentials(dir, {
      CLAUDE_CODE_OAUTH_TOKEN: "oauth-env-token-00000000",
    }).status();
    assert.equal(withEnvironment.configured, true);
    assert.equal(withEnvironment.remedy, null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
