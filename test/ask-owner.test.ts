import assert from "node:assert/strict";
import test from "node:test";
import type { EnvironmentService } from "@overlord/core/application";
import { WorkTools } from "../src/work-tools.js";
import { fixture } from "./fixtures/engine.js";

test("ask_owner keeps the agent's question on the Work until the owner answers", async () => {
  const f = await fixture();
  try {
    const tools = new WorkTools({
      stores: f.repository,
      resources: { workspace: () => undefined } as unknown as EnvironmentService,
      scheduler: () => f.scheduler,
      source: async () => {
        throw Error("no linear");
      },
    });
    f.runtime.run = async (request) => {
      assert.ok(tools.list(request.work).some((tool) => tool.name === "ask_owner"));
      await assert.rejects(
        tools.call(
          request.executionId,
          "ask_owner",
          { question: "Which one?", options: ["a", "b", "c", "d", "e", "f"] },
          AbortSignal.timeout(5000),
        ),
        /Invalid options/,
      );
      await tools.call(
        request.executionId,
        "ask_owner",
        { question: "  Which database should the import use?  ", options: ["Postgres", "SQLite"] },
        AbortSignal.timeout(5000),
      );
      return { output: "I need one decision before I go on.", handle: null };
    };
    const work = await f.service.create({
      prompt: "Import the data",
      agentId: "developer",
      workspaceId: "empty",
      environmentId: "docker",
      idempotencyKey: "ask-1",
    });
    await f.scheduler.tick();
    await f.scheduler.drain();
    const asked = f.repository.works.getWork(work.id)!;
    assert.equal(asked.status, "waiting");
    assert.equal(asked.question?.text, "Which database should the import use?");
    assert.deepEqual(asked.question?.options, ["Postgres", "SQLite"]);

    f.runtime.run = async () => ({ output: "Using Postgres.", handle: null });
    await f.commands.followUp(work.id, "Postgres", "answer-1");
    assert.equal(f.repository.works.getWork(work.id)?.question, null, "the reply answers it");
  } finally {
    await f.close();
  }
});
