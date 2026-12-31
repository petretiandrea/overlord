import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { EnvironmentService } from "@overlord/core/application";
import { KnowledgeInstructions, KnowledgeStore } from "../src/knowledge.js";
import { knowledgeHttp } from "../src/http/knowledge.js";
import { WorkTools } from "../src/work/tools.js";
import { createOverlordServer } from "../src/http/server.js";
import { fixture } from "./fixtures/engine.js";

test("notes, agent memory and playbooks reach later Works as trusted-vs-unverified context", async () => {
  const f = await fixture();
  const playbooks = () => [
    { id: "bugfix", match: "\\b(bug|fix)\\b", instructions: "Write a failing test first." },
  ];
  const store = new KnowledgeStore(await mkdtemp(join(tmpdir(), "overlord-knowledge-")));
  const server = createOverlordServer({ apiToken: "t" }, [knowledgeHttp(store)]);
  await new Promise<void>((resolve) => server.server.listen(0, "127.0.0.1", resolve));
  const address = server.server.address();
  assert.ok(address && typeof address !== "string");
  const call = (method: string, path: string, body?: unknown) =>
    fetch("http://127.0.0.1:" + address.port + path, {
      method,
      headers: { Authorization: "Bearer t", "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
  try {
    const created = await call("POST", "/knowledge", {
      repository: "Acme/Backend",
      text: "Use pnpm, never npm.",
    });
    assert.equal(created.status, 201);
    assert.equal((await call("POST", "/knowledge", { repository: "bad", text: "x" })).status, 422);

    const tools = new WorkTools({
      stores: f.repository,
      resources: { workspace: () => undefined } as unknown as EnvironmentService,
      scheduler: () => f.scheduler,
      source: async () => {
        throw Error("no linear");
      },
      knowledge: store,
    });
    let sawTool = false;
    f.runtime.run = async (request) => {
      sawTool = tools.list(request.work).some((tool) => tool.name === "remember_note");
      await tools.call(
        request.executionId,
        "remember_note",
        { note: "Tests need docker compose up db", repository: "acme/backend" },
        AbortSignal.timeout(5000),
      );
      await assert.rejects(
        tools.call(
          request.executionId,
          "remember_note",
          { note: "api_key = abc" },
          AbortSignal.timeout(5000),
        ),
        /secrets/,
      );
      return { output: "ok", handle: null };
    };
    const first = await f.service.create({
      prompt: "Explore",
      agentId: "developer",
      workspaceId: "empty",
      environmentId: "docker",
      idempotencyKey: "k-1",
    });
    await f.scheduler.tick();
    await f.scheduler.drain();
    assert.ok(sawTool);
    assert.equal(store.list().filter((n) => n.source === "agent").length, 1);

    const work = await f.service.create({
      prompt: "Fix the login bug",
      agentId: "developer",
      workspaceId: "empty",
      environmentId: "docker",
      idempotencyKey: "k-2",
      repositoryHints: ["https://github.com/acme/backend.git"],
    });
    const instructions = await new KnowledgeInstructions(
      { load: async () => "BASE" },
      store,
      f.repository.works,
      () => f.settings.execution,
      playbooks,
    ).load(f.repository.works.getWork(work.id)!, AbortSignal.timeout(1000));
    assert.match(instructions, /^BASE/);
    // Playbooks are no longer pasted into the prompt: they are on-demand skills.
    assert.doesNotMatch(instructions, /failing test first/);
    const loader = new KnowledgeInstructions(
      { load: async () => "BASE" },
      store,
      f.repository.works,
      () => f.settings.execution,
      playbooks,
    );
    const skills = await loader.skills(
      f.repository.works.getWork(work.id)!,
      AbortSignal.timeout(1000),
    );
    assert.deepEqual(
      skills.map((s) => [s.id, s.relevant]),
      [["bugfix", true]],
    );
    assert.match(skills[0].body, /failing test first/);
    const unrelated = await loader.skills(
      f.repository.works.getWork(first.id)!,
      AbortSignal.timeout(1000),
    );
    assert.equal(unrelated[0].relevant, false, "listed, but not flagged for an unrelated request");
    assert.match(instructions, /administrator\)\n- \[acme\/backend\] Use pnpm/);
    assert.match(instructions, /unverified[\s\S]*docker compose up db/);

    // A Work without the repository hint sees neither repository note.
    const other = await new KnowledgeInstructions(
      { load: async () => "BASE" },
      store,
      f.repository.works,
      () => f.settings.execution,
      playbooks,
    ).load(f.repository.works.getWork(first.id)!, AbortSignal.timeout(1000));
    assert.doesNotMatch(other, /pnpm|docker compose/);
    assert.doesNotMatch(other, /Playbook/);

    const id = (await created.json()).id;
    assert.equal((await call("DELETE", "/knowledge/" + id)).status, 204);
    assert.equal((await call("DELETE", "/knowledge/" + id)).status, 404);
  } finally {
    await server.close();
    await f.close();
  }
});

test("execution.playbooks is no longer configuration: playbooks come from the registry", async () => {
  const { orchestrationConfigSchema } = await import("../src/config/orchestration-config.js");
  const { config } = await import("./fixtures/orchestration.js");
  const base = config();
  assert.ok(orchestrationConfigSchema.safeParse(base).success);
  assert.equal(
    orchestrationConfigSchema.safeParse({
      ...base,
      execution: { ...base.execution, playbooks: [{ id: "x", match: "x", instructions: "x" }] },
    }).success,
    false,
  );
});
