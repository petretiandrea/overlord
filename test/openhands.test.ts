import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { OpenHandsRunner, type Project } from "@overlord/core";

const workspaceId = randomUUID();
const project: Project = {
  id: "pilot",
  repository: "https://example.test/repo.git",
  baseBranch: "main",
  recipePath: "overlord.yaml",
  maxConcurrentRuns: 1,
};
let server: Server;
let host = "";
let creates = 0;
let interrupts = 0;
let deletes = 0;
let messages = 0;
let exists = false;
let recipeExists = false;
const events: Record<string, unknown>[] = [];
let lastCreate: Record<string, unknown> = {};

before(async () => {
  server = createServer(async (request, response) => {
    const url = new URL(request.url!, "http://localhost");
    const send = (status: number, body: unknown = {}) => {
      response.writeHead(status, { "Content-Type": "application/json" });
      response.end(JSON.stringify(body));
    };
    if (request.headers["x-session-api-key"] !== "secret") return send(401);
    if (request.method === "POST" && url.pathname === "/api/conversations") {
      creates++;
      lastCreate = JSON.parse(
        await new Promise<string>((resolve) => {
          let body = "";
          request.on("data", (chunk: Buffer) => {
            body += chunk.toString();
          });
          request.on("end", () => resolve(body));
        }),
      ) as Record<string, unknown>;
      exists = true;
      return send(200, {
        id: workspaceId,
        execution_status: "idle",
        workspace: { working_dir: `/tmp/conversation-worktrees/${workspaceId}/repo` },
      });
    }
    if (url.pathname === `/api/conversations/${workspaceId}`) {
      if (!exists) return send(404);
      if (request.method === "DELETE") {
        deletes++;
        exists = false;
        response.writeHead(200);
        response.end();
        return;
      }
      return send(200, {
        id: workspaceId,
        execution_status: "idle",
        workspace: { working_dir: `/tmp/conversation-worktrees/${workspaceId}/repo` },
        runtime_info: { runtime_status: "available" },
      });
    }
    if (url.pathname === `/api/conversations/${workspaceId}/runtime`)
      return send(200, { runtime_status: "available", can_resume: true, runtime_error: null });
    if (url.pathname === "/api/files/download") return send(recipeExists ? 200 : 404);
    if (url.pathname === `/api/conversations/${workspaceId}/events/search`)
      return send(200, { items: events });
    if (url.pathname === `/api/conversations/${workspaceId}/events` && request.method === "POST") {
      messages++;
      events.push({ id: randomUUID(), kind: "ActionEvent", action: { command: "secret token" } });
      events.push({
        id: randomUUID(),
        kind: "MessageEvent",
        source: "agent",
        llm_message: { content: [{ type: "text", text: `reply ${messages}` }] },
      });
      return send(200, { success: true });
    }
    if (url.pathname === `/api/conversations/${workspaceId}/interrupt`) {
      interrupts++;
      return send(200, { success: true });
    }
    return send(404);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No listener");
  host = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

test("create, reattach, follow-up, filtered events and cleanup", async () => {
  const runner = new OpenHandsRunner(host, "secret", {
    pilot: { sourcePath: "/srv/repos/repo", agentProfileId: randomUUID() },
  });
  const workspace = await runner.prepare(workspaceId, project);
  assert.equal(workspace, `openhands:${workspaceId}`);
  assert.equal(await runner.prepare(workspaceId, project), workspace);
  assert.equal(creates, 1);
  assert.equal(lastCreate.conversation_runtime, "docker");
  assert.equal(lastCreate.worktree, true);
  assert.deepEqual(lastCreate.workspace, { working_dir: "/srv/repos/repo" });
  const recipe = await runner.recipeForWorkspace(workspace, project);
  const observed: unknown[] = [];
  const first = await runner.execute(
    workspace,
    recipe,
    "first",
    (event) => observed.push(event),
    new AbortController().signal,
  );
  assert.equal(first.summary, "reply 1");
  assert.equal(first.threadId, workspaceId);
  assert.doesNotMatch(JSON.stringify(observed), /secret token/);
  const second = await runner.execute(
    workspace,
    recipe,
    "second",
    (event) => observed.push(event),
    new AbortController().signal,
    workspaceId,
  );
  assert.equal(second.summary, "reply 2");
  assert.equal(messages, 2);
  assert.deepEqual(await runner.inspectWorkspace(workspace), {
    provider: "openhands",
    id: workspaceId,
  });
  await runner.stopWorkspace(workspace);
  assert.equal(interrupts, 1);
  await runner.dispose(workspace);
  assert.equal(deletes, 1);
  assert.equal(await runner.inspectWorkspace(workspace), null);
});

test("custom recipe fails closed", async () => {
  recipeExists = true;
  const runner = new OpenHandsRunner(host, "secret", {
    pilot: { sourcePath: "/srv/repos/repo", agentProfileId: randomUUID() },
  });
  await assert.rejects(runner.prepare(workspaceId, project), /does not support project recipe/);
  recipeExists = false;
});
