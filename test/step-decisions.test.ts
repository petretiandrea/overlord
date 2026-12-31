import { testGate } from "./fixtures/step-gate.js";
import { onDatabase } from "./fixtures/sqlite.js";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SqliteApprovalRepository } from "@overlord/core/adapters/sqlite-approvals";
import { createOverlordServer } from "../src/http/server.js";
import { stepDecisionsHttp } from "../src/http/step-decisions.js";
import { fixture } from "./fixtures/engine.js";

test("one approval event over HTTP: first decision wins, a repeat starts no new turn", async () => {
  const f = await fixture();
  const approvals = onDatabase(
    join(mkdtempSync(join(tmpdir(), "overlord-decisions-")), "a.db"),
    (db) => new SqliteApprovalRepository(db),
  );
  const server = createOverlordServer({ apiToken: "t" }, [
    {
      protectedRouter: stepDecisionsHttp(
        testGate({ approvals, work: f.commands }),
        f.repository.works,
      ),
      close: async () => {},
    },
  ]);
  await new Promise<void>((resolve) => server.server.listen(0, "127.0.0.1", resolve));
  const address = server.server.address();
  assert.ok(address && typeof address !== "string");
  const url = "http://127.0.0.1:" + address.port;
  const headers = { Authorization: "Bearer t", "Content-Type": "application/json" };
  const post = (path: string, body: unknown) =>
    fetch(url + path, { method: "POST", headers, body: JSON.stringify(body) });
  try {
    const work = await f.service.create({
      prompt: "Needs approval",
      agentId: "developer",
      workspaceId: "empty",
      environmentId: "docker",
      idempotencyKey: "decision-1",
    });
    const path = `/work/${work.id}/decisions`;
    assert.equal((await post(path, { step: "deploy", decision: "approve" })).status, 422);
    assert.equal((await post(path, { step: "plan", decision: "maybe" })).status, 422);
    assert.equal((await post(path, { step: "plan", decision: "approve", extra: 1 })).status, 422);
    assert.equal(
      (await post("/work/nope/decisions", { step: "plan", decision: "approve" })).status,
      404,
    );

    const inputsBefore = f.repository.works.listInputs(work.id).length;
    const granted = await post(path, {
      step: "requirements",
      revision: 1,
      decision: "approve",
      note: "go",
    });
    assert.equal(granted.status, 202);
    const body = (await granted.json()) as { recorded: boolean; decision: { type: string } };
    assert.equal(body.recorded, true);
    assert.equal(body.decision.type, "approval.granted");
    assert.equal(f.repository.works.listInputs(work.id).length, inputsBefore + 1);
    assert.match(
      f.repository.works.listInputs(work.id).at(-1)!.input,
      /Step "requirements" approved.*Note: go/,
    );

    const contradiction = await post(path, {
      step: "requirements",
      revision: 1,
      decision: "reject",
    });
    assert.equal(contradiction.status, 200);
    const same = (await contradiction.json()) as { recorded: boolean; decision: { type: string } };
    assert.equal(same.recorded, false);
    assert.equal(same.decision.type, "approval.granted");
    assert.equal(f.repository.works.listInputs(work.id).length, inputsBefore + 1);

    const rejected = await post(path, {
      step: "plan",
      revision: 2,
      decision: "reject",
      note: "smaller",
    });
    assert.equal(rejected.status, 202);
    assert.match(
      f.repository.works.listInputs(work.id).at(-1)!.input,
      /rejected.*Reason: smaller.*approval again/,
    );

    const list = (await (await fetch(url + path, { headers })).json()) as { decisions: unknown[] };
    assert.equal(list.decisions.length, 2);
  } finally {
    await new Promise((resolve) => server.server.close(resolve));
    approvals.close();
  }
});

test("approving a plan queues no turn and reopens a parked Work", async () => {
  const f = await fixture();
  const approvals = onDatabase(
    join(mkdtempSync(join(tmpdir(), "overlord-decisions-")), "a.db"),
    (db) => new SqliteApprovalRepository(db),
  );
  const server = createOverlordServer({ apiToken: "t" }, [
    {
      protectedRouter: stepDecisionsHttp(
        testGate({ approvals, work: f.commands }),
        f.repository.works,
      ),
      close: async () => {},
    },
  ]);
  await new Promise<void>((resolve) => server.server.listen(0, "127.0.0.1", resolve));
  const address = server.server.address();
  assert.ok(address && typeof address !== "string");
  try {
    const work = await f.service.create({
      prompt: "Plan first",
      agentId: "developer",
      workspaceId: "empty",
      environmentId: "docker",
      idempotencyKey: "plan-1",
    });
    const approve = (revision: number) =>
      fetch(`http://127.0.0.1:${address.port}/work/${work.id}/decisions`, {
        method: "POST",
        headers: { Authorization: "Bearer t", "Content-Type": "application/json" },
        body: JSON.stringify({ step: "plan", revision, decision: "approve" }),
      });
    const status = () => f.repository.works.getWork(work.id)!.status;
    const before = f.repository.works.listInputs(work.id).length;
    assert.equal((await approve(1)).status, 202);
    assert.equal(f.repository.works.listInputs(work.id).length, before);

    f.scheduler.closeWork(work.id);
    assert.equal(status(), "completed");
    assert.equal((await approve(2)).status, 202);
    assert.equal(status(), "waiting", "the approved Tasks can run");
    assert.equal(f.repository.works.listInputs(work.id).length, before);
  } finally {
    await new Promise((resolve) => server.server.close(resolve));
    approvals.close();
    await f.close();
  }
});
