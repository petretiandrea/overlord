import { onDatabase } from "./fixtures/sqlite.js";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import { createOverlordServer } from "../src/server.js";
import { createSetupIntegration } from "../src/setup.js";
import { AgentStore } from "@overlord/core";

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
  const app = createOverlordServer(store, { apiToken: "admin" }, [createSetupIntegration(dir)]);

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
    assert.equal((await fetch(`${base}/setup/status`)).status, 401);
    assert.equal((await fetch(`${base}/setup/login/codex`, { method: "POST" })).status, 401);

    const headers = { authorization: "Bearer admin" };
    const status = await fetch(`${base}/setup/status`, { headers });
    assert.deepEqual(await status.json(), { codex: true });
    assert.equal(
      (await fetch(`${base}/setup/login/codex`, { method: "POST", headers })).status,
      202,
    );
    let job: { state: string; output: string; deviceCode?: string } | null = null;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      job = (await (await fetch(`${base}/setup/job`, { headers })).json()) as typeof job;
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
  let login: { state: "active" | "in_use" | "login_required"; workId: string | null } = {
    state: "in_use",
    workId: "work-7",
  };
  const app = createOverlordServer(store, { apiToken: "admin" }, [
    createSetupIntegration(dir, async () => login),
  ]);
  try {
    await new Promise<void>((resolve) => app.server.listen(0, "127.0.0.1", resolve));
    const address = app.server.address();
    if (!address || typeof address === "string") throw new Error("No TCP address");
    const url = `http://127.0.0.1:${address.port}/setup/status`;
    const headers = { authorization: "Bearer admin" };
    assert.deepEqual(await (await fetch(url, { headers })).json(), {
      codex: true,
      login: { state: "in_use", workId: "work-7" },
    });
    login = { state: "login_required", workId: null };
    assert.deepEqual(await (await fetch(url, { headers })).json(), {
      codex: false,
      login: { state: "login_required", workId: null },
    });
  } finally {
    await app.close();
    store.close();
    process.env.PATH = oldPath;
    rmSync(dir, { recursive: true, force: true });
  }
});
