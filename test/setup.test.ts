import { onDatabase } from "./fixtures/sqlite.js";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import { createOverlordServer } from "../src/server.js";
import { CodexChatGptCredentials } from "@overlord/codex";
import { runtimeHttp } from "../src/runtime-http.js";
import { builtinRuntimes, createRuntimes } from "../src/runtimes.js";
import { AgentStore } from "@overlord/core";

async function codexStatus(base: string) {
  const response = await fetch(`${base}/runtimes`, {
    headers: { authorization: "Bearer admin" },
  });
  const { runtimes } = (await response.json()) as {
    runtimes: { id: string; status: { connected: boolean } }[];
  };
  return runtimes.find((runtime) => runtime.id === "codex")!.status;
}

test("setup UI protects login controls and starts Codex device flow", async () => {
  const dir = mkdtempSync(join(tmpdir(), "overlord-setup-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  if (process.platform === "win32")
    writeFileSync(
      join(bin, "codex.ps1"),
      'param($ActionName, $SubAction)\nif (-not (Test-Path $env:CODEX_HOME)) { exit 1 }\nif ($SubAction -eq "status") { Write-Output "Logged in using ChatGPT" } else { Write-Output "Open device URL and enter code ABCD-EFGH" }\n',
    );
  else
    writeFileSync(
      join(bin, "codex"),
      '#!/bin/sh\nif [ ! -d "$CODEX_HOME" ]; then echo "CODEX_HOME does not exist" >&2; exit 1; fi\nif [ "$2" = status ]; then echo "Logged in using ChatGPT"; else echo "Open device URL and enter code ABCD-EFGH"; fi\n',
      { mode: 0o755 },
    );
  writeFileSync(join(bin, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}${delimiter}${oldPath}`;
  const store = onDatabase(join(dir, "state.db"), (db) => new AgentStore(db));
  const app = createOverlordServer(store, { apiToken: "admin" }, [
    runtimeHttp(createRuntimes(builtinRuntimes, dir)),
  ]);

  try {
    await new Promise<void>((resolve) => app.server.listen(0, "127.0.0.1", resolve));
    const address = app.server.address();
    if (!address || typeof address === "string") throw new Error("No TCP address");
    const base = `http://127.0.0.1:${address.port}`;
    const page = await fetch(`${base}/app/integrations`);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /<div id="root"><\/div>/);
    const script = html.match(/src="([^"]+\.js)"/)?.[1];
    assert.ok(script);
    assert.equal((await fetch(`${base}${script}`)).status, 200);
    assert.equal((await fetch(`${base}/runtimes`)).status, 401);
    assert.equal((await fetch(`${base}/runtimes/codex/login`, { method: "POST" })).status, 401);

    const headers = { authorization: "Bearer admin" };
    assert.equal((await codexStatus(base)).connected, true);
    assert.equal(
      (await fetch(`${base}/runtimes/claude/login`, { method: "POST", headers })).status,
      404,
    );
    assert.equal(
      (await fetch(`${base}/runtimes/codex/login`, { method: "POST", headers })).status,
      202,
    );
    let job: { state: string; output: string; deviceCode?: string } | null = null;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      job = (await (await fetch(`${base}/runtime-login`, { headers })).json()) as typeof job;
      if (job?.state === "done") break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(job?.state, "done");
    assert.match(job.output, /Open device URL/);
    assert.equal(job.deviceCode, "ABCD-EFGH");
  } finally {
    await app.close();
    store.close();
    process.env.PATH = oldPath;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("setup status reports the Codex login lease state and fails readiness when login is required", async () => {
  const dir = mkdtempSync(join(tmpdir(), "overlord-setup-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  if (process.platform === "win32")
    writeFileSync(join(bin, "codex.ps1"), 'Write-Output "Logged in using ChatGPT"\n');
  else
    writeFileSync(join(bin, "codex"), '#!/bin/sh\necho "Logged in using ChatGPT"\n', {
      mode: 0o755,
    });
  writeFileSync(join(bin, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}${delimiter}${oldPath}`;
  const store = onDatabase(join(dir, "state.db"), (db) => new AgentStore(db));
  let workId: string | null = "work-7";
  const app = createOverlordServer(store, { apiToken: "admin" }, [
    runtimeHttp(createRuntimes(builtinRuntimes, dir), () => workId),
  ]);
  try {
    await new Promise<void>((resolve) => app.server.listen(0, "127.0.0.1", resolve));
    const address = app.server.address();
    if (!address || typeof address === "string") throw new Error("No TCP address");
    const base = `http://127.0.0.1:${address.port}`;
    assert.deepEqual(await codexStatus(base), {
      connected: true,
      loginRequired: false,
      workId: "work-7",
    });
    workId = null;
    await new CodexChatGptCredentials(dir).markLoginRequired();
    assert.deepEqual(await codexStatus(base), {
      connected: false,
      loginRequired: true,
      workId: null,
    });
  } finally {
    await app.close();
    store.close();
    process.env.PATH = oldPath;
    rmSync(dir, { recursive: true, force: true });
  }
});
