import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { openStores } from "./fixtures/sqlite.js";
import { fixture } from "./fixtures/engine.js";

interface Controller {
  child: ReturnType<typeof spawn>;
  call(method: string, path: string, body?: unknown): Promise<Response>;
}

const freePort = () =>
  new Promise<number>((resolve) => {
    const server = createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });

/**
 * Stops the controller: it exits by itself when asked to restart, which also works where signals are refused. The
 * kill is for a controller that never answered.
 */
async function stop({ child, call }: Controller) {
  if (child.exitCode !== null) return;
  const exited = new Promise((resolve) => child.once("exit", resolve));
  const asked = await call("POST", "/settings/restart").then(
    (response) => response.status === 202,
    () => false,
  );
  if (!asked) child.kill("SIGKILL");
  await exited;
}

/**
 * The composition root itself: what is saved through the API must bind the running controller, which unit tests
 * wiring their own objects cannot show.
 */
test("settings saved in the console bind the running controller", async () => {
  const directory = await mkdtemp(join(tmpdir(), "overlord-live-"));
  const f = await fixture();
  let controller: Controller | undefined;
  try {
    const settings = structuredClone(f.settings);
    settings.agents[0].runtime = "codex";
    await writeFile(join(directory, "orchestration.json"), JSON.stringify(settings));
    // A closed-over Work with two failed deliveries, as left by an earlier run of the controller.
    const work = await f.service.create({
      prompt: "Research requested",
      agentId: "developer",
      workspaceId: "empty",
      environmentId: "docker",
      idempotencyKey: "live",
    });
    const stores = openStores(join(directory, "execution.db"));
    stores.works.insertWork({ ...work, status: "waiting" });
    for (const id of ["outbound", "before", "after"])
      stores.outbox.saveOutbox({
        action: {
          id,
          integrationId: work.integrationId,
          workId: work.id,
          executionId: "earlier",
          kind: "resource.comment",
          target: {
            provider: work.resource.provider,
            type: work.resource.type,
            id: work.resource.id,
          },
          idempotencyKey: id,
          attributes: { body: "Result" },
        },
        status: "failed",
        attempt: 1,
        availableAt: Date.now(),
        lease: null,
        error: "failed",
      });
    stores.close();

    const port = await freePort();
    let log = "";
    const child = spawn(process.execPath, ["--import", "tsx", "src/main.ts"], {
      env: {
        PATH: process.env.PATH,
        OVERLORD_DATA_DIR: directory,
        OVERLORD_API_TOKEN: "t",
        PORT: String(port),
        SSH_KEY: join(directory, "key"),
        SSH_KNOWN_HOSTS: join(directory, "known_hosts"),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout!.on("data", (chunk) => (log += chunk));
    child.stderr!.on("data", (chunk) => (log += chunk));
    const call = (method: string, path: string, body?: unknown) =>
      fetch(`http://127.0.0.1:${port}${path}`, {
        method,
        headers: { authorization: "Bearer t", "content-type": "application/json" },
        body: body ? JSON.stringify(body) : undefined,
      });
    controller = { child, call };
    let up = false;
    for (let attempt = 0; attempt < 300 && !up && child.exitCode === null; attempt += 1) {
      up = await call("GET", "/settings").then(
        (response) => response.ok,
        () => false,
      );
      if (!up) await delay(100);
    }
    assert.ok(up, log);

    const save = async (section: string, value: unknown) => {
      const view = (await (await call("GET", "/settings")).json()) as { revision: number };
      const saved = await call("PUT", `/settings/${section}`, {
        expectedRevision: view.revision,
        value,
      });
      assert.deepEqual(((await saved.json()) as { pendingRestart: string[] }).pendingRestart, []);
    };
    const archive = () => call("POST", `/orchestration/works/${work.id}/archive`);
    assert.equal((await archive()).status, 503, "retention starts switched off");
    await save("workspaceRetention", { enabled: true });
    assert.equal((await archive()).status, 404, "on now: the Work only has no workspace yet");

    // Added while running: reconciliation asks the new publisher, which stops at the missing token.
    const verification = async () => {
      const report = (await (await call("POST", `/work/${work.id}/reconcile`)).json()) as {
        items: { actionId: string; detail: string }[];
      };
      return report.items.find((item) => item.actionId === "outbound")?.detail;
    };
    assert.equal(await verification(), "Provider cannot be verified", log);
    await save("outboundIntegrations", [
      { id: work.integrationId, provider: "linear", tokenEnv: "UNSET_LINEAR_TOKEN" },
    ]);
    assert.equal(await verification(), "Provider verification failed", log);

    // Execution switched off and on again, and a remote machine added and removed, on the running controller.
    const enabled = async () =>
      ((await (await call("GET", "/orchestration/status")).json()) as { executionEnabled: boolean })
        .executionEnabled;
    await save("execution", { enabled: false });
    assert.equal(await enabled(), false);
    await save("execution", { enabled: true });
    assert.equal(await enabled(), true);
    const machine = {
      id: "builder",
      destination: "ci@127.0.0.1",
      port: 1,
      identityFileEnv: "SSH_KEY",
      knownHostsFileEnv: "SSH_KNOWN_HOSTS",
      workspaceRoot: "/srv/overlord",
    };
    const refused = await call("PUT", "/settings/sshBackends", {
      expectedRevision: ((await (await call("GET", "/settings")).json()) as { revision: number })
        .revision,
      value: [{ ...machine, identityFileEnv: "UNSET_KEY" }],
    });
    assert.equal(refused.status, 422, log);
    await save("sshBackends", [machine]);
    await save("sshBackends", []);

    assert.equal((await call("POST", "/orchestration/outbox/before/retry")).status, 202, log);
    await save("execution", { allowedActions: [] });
    const denied = await call("POST", "/orchestration/outbox/after/retry");
    assert.equal(denied.status, 400);
    assert.match(((await denied.json()) as { error: string }).error, /not authorized/);
  } finally {
    if (controller) await stop(controller);
    await f.close();
    await rm(directory, { recursive: true, force: true });
  }
});
