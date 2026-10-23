import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Script } from "node:vm";
import { Coordinator } from "@overlord/core";
import { WorkspaceRunner } from "@overlord/core";
import { createOverlordServer } from "../src/server.js";
import { createSetupIntegration } from "../src/setup.js";
import { Store } from "@overlord/core";
import { CodexAgent } from "@overlord/codex";
import { DevContainerEnvironment } from "@overlord/devcontainer";

test("setup UI protects login controls and starts Codex device flow", async () => {
  const dir = mkdtempSync(join(tmpdir(), "overlord-setup-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "codex"),
    '#!/bin/sh\nif [ ! -d "$CODEX_HOME" ]; then echo "CODEX_HOME does not exist" >&2; exit 1; fi\nif [ "$2" = status ]; then echo "Logged in using ChatGPT"; else echo "Open device URL and enter code ABCD-EFGH"; fi\n',
    { mode: 0o755 },
  );
  writeFileSync(join(bin, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}:${oldPath}`;
  const store = new Store(join(dir, "state.db"));
  const coordinator = new Coordinator(
    [],
    store,
    new WorkspaceRunner(
      join(dir, "work"),
      new DevContainerEnvironment(join(dir, "work")),
      new CodexAgent(),
    ),
    async () => null,
  );
  const app = createOverlordServer(coordinator, store, { apiToken: "admin" }, [
    createSetupIntegration(dir),
  ]);

  try {
    await new Promise<void>((resolve) => app.server.listen(0, "127.0.0.1", resolve));
    const address = app.server.address();
    if (!address || typeof address === "string") throw new Error("No TCP address");
    const base = `http://127.0.0.1:${address.port}`;
    const page = await fetch(`${base}/setup`);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /id="codex-code"/);
    assert.match(html, /id="codex-login"/);
    assert.match(html, /può importare automaticamente repository accessibile/);
    assert.match(html, /Verifica accesso ai progetti Overlord/);
    const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
    assert.ok(script);
    assert.doesNotThrow(() => new Script(script));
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
    for (let attempt = 0; attempt < 20; attempt += 1) {
      job = (await (await fetch(`${base}/setup/job`, { headers })).json()) as typeof job;
      if (job?.state === "done") break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(job?.state, "done");
    assert.match(job.output, /Open device URL/);
    assert.equal(job.deviceCode, "ABCD-EFGH");
  } finally {
    await app.close();
    await coordinator.stop();
    store.close();
    process.env.PATH = oldPath;
    rmSync(dir, { recursive: true, force: true });
  }
});
