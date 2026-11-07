import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Coordinator } from "@overlord/core";
import { WorkspaceRunner } from "@overlord/core";
import { DockerEnvironment } from "@overlord/docker";
import { createOverlordServer } from "../src/server.js";
import { Store } from "@overlord/core";
import { createLinearIntegration } from "@overlord/linear";
import { LinearStore } from "@overlord/linear";
import { CodexAgent } from "@overlord/codex";

test("HTTP API requires token; Linear webhook checks raw signature and timestamp", async () => {
  const dir = mkdtempSync(join(tmpdir(), "overlord-http-"));
  const databasePath = join(dir, "state.db");
  const store = new Store(databasePath);
  const coordinator = new Coordinator(
    [],
    store,
    new WorkspaceRunner(
      join(dir, "work"),
      new DockerEnvironment(join(dir, "work")),
      new CodexAgent(),
    ),
  );
  const linear = createLinearIntegration(coordinator, store, databasePath, {
    webhookSecret: "hook-secret",
  });
  const app = createOverlordServer(coordinator, store, { apiToken: "admin-secret" }, [linear]);

  try {
    await new Promise<void>((resolve) => app.server.listen(0, "127.0.0.1", resolve));
    const address = app.server.address();
    if (!address || typeof address === "string") throw new Error("No TCP address");
    const base = `http://127.0.0.1:${address.port}`;

    assert.equal((await fetch(`${base}/health`)).status, 200);
    const dashboard = await fetch(`${base}/dashboard`);
    assert.equal(dashboard.status, 200);
    const dashboardHtml = await dashboard.text();
    assert.match(dashboardHtml, /<div id="root"><\/div>/);
    assert.equal((await fetch(`${base}/app/projects`)).status, 200);
    assert.equal((await fetch(`${base}/tasks`)).status, 401);
    assert.equal((await fetch(`${base}/tasks/00000000-0000-0000-0000-000000000000`)).status, 401);

    const raw = Buffer.from(JSON.stringify({ type: "Issue", action: "update" }));
    const headers = {
      "linear-delivery": "delivery-1",
      "linear-timestamp": String(Date.now()),
      "linear-signature": createHmac("sha256", "hook-secret").update(raw).digest("hex"),
    };

    assert.equal(
      (
        await fetch(`${base}/linear/webhook`, {
          method: "POST",
          headers: { ...headers, "linear-signature": "bad" },
          body: raw,
        })
      ).status,
      401,
    );
    assert.equal(
      (
        await fetch(`${base}/linear/webhook`, {
          method: "POST",
          headers: { ...headers, "linear-timestamp": "0" },
          body: raw,
        })
      ).status,
      401,
    );

    const accepted = await fetch(`${base}/linear/webhook`, { method: "POST", headers, body: raw });
    assert.equal(accepted.status, 200);
    assert.deepEqual(await accepted.json(), { accepted: true });

    const duplicate = await fetch(`${base}/linear/webhook`, { method: "POST", headers, body: raw });
    assert.deepEqual(await duplicate.json(), { accepted: false });
  } finally {
    await app.close();
    await coordinator.stop();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Linear stop cancels task before credential lookup and records early stop", async () => {
  const dir = mkdtempSync(join(tmpdir(), "overlord-stop-"));
  const databasePath = join(dir, "state.db");
  const store = new Store(databasePath);
  const coordinator = new Coordinator(
    [],
    store,
    new WorkspaceRunner(
      join(dir, "work"),
      new DockerEnvironment(join(dir, "work")),
      new CodexAgent(),
    ),
  );
  const linear = createLinearIntegration(coordinator, store, databasePath, {
    webhookSecret: "hook-secret",
  });
  const app = createOverlordServer(coordinator, store, { apiToken: "admin-secret" }, [linear]);

  try {
    await new Promise<void>((resolve) => app.server.listen(0, "127.0.0.1", resolve));
    const address = app.server.address();
    if (!address || typeof address === "string") throw new Error("No TCP address");

    const task = store.createTask("project", "work", "linear", "session-1", "task-1");
    const body = Buffer.from(
      JSON.stringify({
        type: "AgentSessionEvent",
        action: "prompted",
        organizationId: "org-1",
        agentSession: { id: "session-1" },
        agentActivity: { signal: "stop" },
      }),
    );

    const response = await fetch(`http://127.0.0.1:${address.port}/linear/webhook`, {
      method: "POST",
      body,
      headers: {
        "linear-delivery": "stop-1",
        "linear-timestamp": String(Date.now()),
        "linear-signature": createHmac("sha256", "hook-secret").update(body).digest("hex"),
      },
    });

    assert.equal(response.status, 200);
    assert.equal(store.getTask(task.id)?.status, "cancelled");

    const linearStore = new LinearStore(databasePath);
    assert.equal(linearStore.isLinearSessionStopped("session-1"), true);
    linearStore.close();
  } finally {
    await app.close();
    await coordinator.stop();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("core API starts without Linear configuration", async () => {
  const dir = mkdtempSync(join(tmpdir(), "overlord-core-http-"));
  const store = new Store(join(dir, "state.db"));
  const coordinator = new Coordinator(
    [
      {
        id: "project",
        repository: "https://example.com/repo.git",
        baseBranch: "main",
        recipePath: "overlord.yaml",
        maxConcurrentRuns: 1,
      },
    ],
    store,
    new WorkspaceRunner(
      join(dir, "work"),
      new DockerEnvironment(join(dir, "work")),
      new CodexAgent(),
    ),
  );
  await coordinator.stop();
  const app = createOverlordServer(coordinator, store, { apiToken: "admin-secret" });

  try {
    await new Promise<void>((resolve) => app.server.listen(0, "127.0.0.1", resolve));
    const address = app.server.address();
    if (!address || typeof address === "string") throw new Error("No TCP address");
    const base = `http://127.0.0.1:${address.port}`;

    assert.equal((await fetch(`${base}/health`)).status, 200);
    assert.equal(
      (
        await fetch(`${base}/linear/webhook`, {
          method: "POST",
          headers: { authorization: "Bearer admin-secret" },
        })
      ).status,
      404,
    );

    const headers = { authorization: "Bearer admin-secret", "content-type": "application/json" };
    const submitted = await fetch(`${base}/tasks`, {
      method: "POST",
      headers,
      body: JSON.stringify({ projectId: "project", prompt: "Fix bug" }),
    });

    assert.equal(submitted.status, 202);
    const task = (await submitted.json()) as { id: string; workspaceId: string };
    assert.deepEqual(
      ((await (await fetch(`${base}/tasks`, { headers })).json()) as { id: string }[]).map(
        (item) => item.id,
      ),
      [task.id],
    );
    const detail = await fetch(`${base}/tasks/${task.id}`, { headers });
    assert.equal(detail.status, 200);
    assert.equal(
      ((await detail.json()) as { workspaceDetails: { id: string } }).workspaceDetails.id,
      task.workspaceId,
    );
    const workspaces = (await (await fetch(`${base}/workspaces`, { headers })).json()) as {
      id: string;
    }[];
    assert.deepEqual(
      workspaces.map((workspace) => workspace.id),
      [task.workspaceId],
    );
    store.addEvent(
      task.id,
      null,
      "agent.action",
      JSON.stringify({ kind: "tool", phase: "completed", label: "Strumento MCP" }),
    );
    store.addEvent(task.id, null, "agent.event", JSON.stringify({ command: "secret" }));
    const publicEvents = (await (
      await fetch(`${base}/tasks/${task.id}/events`, { headers })
    ).json()) as { type: string }[];
    assert.equal(
      publicEvents.some((event) => event.type === "agent.event"),
      false,
    );
    const rawEvents = (await (
      await fetch(`${base}/tasks/${task.id}/events?raw=1`, { headers })
    ).json()) as { type: string }[];
    assert.equal(
      rawEvents.some((event) => event.type === "agent.event"),
      true,
    );
    const workspaceDetail = await fetch(`${base}/workspaces/${task.workspaceId}`, { headers });
    assert.equal(workspaceDetail.status, 200);
    assert.equal(((await workspaceDetail.json()) as { actions: unknown[] }).actions.length, 1);
    const running = store.claimRun(new Map([["project", 1]]))!;
    const workState = async () =>
      (
        (await (await fetch(`${base}/tasks/${task.id}`, { headers })).json()) as {
          workState: string;
        }
      ).workState;
    assert.equal(await workState(), "reconnecting");
    store.claimRunAttachment(running.id, "server-test", 60_000);
    assert.equal(await workState(), "running");
    store.finishRun(running.id, "failed", null, "Execution environment lost; outcome uncertain");
    assert.equal(await workState(), "needs_attention");
    assert.equal(
      (
        await fetch(`${base}/tasks/${task.id}/instructions`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: "More detail" }),
        })
      ).status,
      202,
    );
    assert.equal(
      (await fetch(`${base}/tasks/${task.id}/events?after=bad`, { headers })).status,
      400,
    );
    assert.equal(
      (await fetch(`${base}/tasks/${task.id}/cancel`, { method: "POST", headers })).status,
      200,
    );
    assert.equal(store.getTask(task.id)?.status, "cancelled");
  } finally {
    await app.close();
    await coordinator.stop();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("project registry and Linear bindings persist through HTTP updates", async () => {
  const dir = mkdtempSync(join(tmpdir(), "overlord-projects-"));
  const databasePath = join(dir, "state.db");
  const store = new Store(databasePath);
  const coordinator = new Coordinator(
    [],
    store,
    new WorkspaceRunner(
      join(dir, "work"),
      new DockerEnvironment(join(dir, "work")),
      new CodexAgent(),
    ),
  );
  await coordinator.stop();
  const linear = createLinearIntegration(coordinator, store, databasePath, {
    webhookSecret: "hook-secret",
  });
  const app = createOverlordServer(coordinator, store, { apiToken: "admin" }, [linear]);

  try {
    await new Promise<void>((resolve) => app.server.listen(0, "127.0.0.1", resolve));
    const address = app.server.address();
    if (!address || typeof address === "string") throw new Error("No TCP address");
    const base = `http://127.0.0.1:${address.port}`;
    const headers = { authorization: "Bearer admin", "content-type": "application/json" };
    const project = {
      id: "outbox-go",
      repository: "https://github.com/petretiandrea/outbox-go.git",
      baseBranch: "main",
      recipePath: "overlord.yaml",
      maxConcurrentRuns: 1,
    };

    assert.equal(
      (await fetch(`${base}/projects`, { method: "POST", body: JSON.stringify(project) })).status,
      401,
    );
    assert.equal(
      (await fetch(`${base}/projects`, { method: "POST", headers, body: JSON.stringify(project) }))
        .status,
      201,
    );
    assert.deepEqual(await (await fetch(`${base}/projects`, { headers })).json(), [project]);
    assert.equal(
      (
        await fetch(`${base}/projects`, {
          method: "POST",
          headers,
          body: JSON.stringify({ ...project, maxConcurrentRuns: 0 }),
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await fetch(`${base}/linear/mappings/outbox-go`, {
          method: "PUT",
          headers,
          body: JSON.stringify({ linearProjectId: "linear-project" }),
        })
      ).status,
      200,
    );
    assert.deepEqual(await (await fetch(`${base}/linear/mappings`, { headers })).json(), [
      { projectId: "outbox-go", linearProjectId: "linear-project" },
    ]);
    assert.deepEqual(store.listProjects(), [project]);
    const reopened = new LinearStore(databasePath);
    assert.deepEqual(reopened.listMappings(), [
      { projectId: "outbox-go", linearProjectId: "linear-project" },
    ]);
    reopened.close();
  } finally {
    await app.close();
    await coordinator.stop();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
