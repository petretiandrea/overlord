import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { run } from "@overlord/core";
import { githubAccessScript } from "../packages/core/src/application/github-access.js";

test("native Git helper resolves per-repository App credentials without storing tokens", async () => {
  const directory = await mkdtemp(join(tmpdir(), "overlord-native-github-"));
  const calls: string[] = [];
  const server = createServer(async (req, res) => {
    assert.equal(req.headers.authorization, "Bearer execution-fixture");
    let input = "";
    for await (const part of req) input += part;
    const repository = JSON.parse(input).repository;
    calls.push(repository);
    if (repository === "acme/denied") {
      res.writeHead(403).end();
      return;
    }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ token: "app-fixture-token", expiresAt: Date.now() + 60000 }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const script = join(directory, "github-access.cjs");
    await writeFile(script, githubAccessScript);
    const env = {
      ...process.env,
      OVERLORD_GITHUB_CREDENTIALS_URL:
        "http://127.0.0.1:" + (server.address() as { port: number }).port,
      OVERLORD_REPOSITORY_TOOLS_TOKEN: "execution-fixture",
    };
    const call = (input: string, operation = "get") =>
      run(process.execPath, [script, "credential", operation], {
        env,
        input,
        signal: AbortSignal.timeout(5000),
      });
    const result = await call("protocol=https\nhost=github.com\npath=acme/backend.git\n\n");
    assert.equal(result.exitCode, 0);
    assert.match(result.output, /username=x-access-token\npassword=app-fixture-token/);
    await call("protocol=https\nhost=github.com\npath=acme/frontend\n\n");
    assert.deepEqual(calls, ["acme/backend", "acme/frontend"]);
    assert.equal(
      (await call("protocol=https\nhost=evil.example\npath=acme/backend\n\n")).output,
      "",
    );
    await call("ignored", "store");
    assert.equal(calls.length, 2);
    const denied = await call("protocol=https\nhost=github.com\npath=acme/denied\n\n");
    assert.equal(denied.exitCode, 1);
    assert.doesNotMatch(denied.output, /app-fixture-token|execution-fixture/);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});
