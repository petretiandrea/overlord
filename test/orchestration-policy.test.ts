import { memoryStores } from "./fixtures/memory.js";
import { forceStatus } from "./fixtures/work-status.js";
import assert from "node:assert/strict";
import test from "node:test";
import { IngestEvent } from "@overlord/core/application";
import { DeterministicRoutingPolicy } from "@overlord/core/domain";
import { config, event, MemoryIngestionRepository } from "./fixtures/orchestration.js";

test("one agent routes two projects to independent environments on the same workspace", () => {
  const router = new DeterministicRoutingPolicy();
  const first = router.resolve(event(), config());
  const second = router.resolve(event({ context: { project: "project-b" } }), config());
  assert.equal(first.outcome, "routed");
  assert.equal(second.outcome, "routed");
  if (first.outcome !== "routed" || second.outcome !== "routed") throw new Error("Missing route");
  assert.equal(first.route.agent.id, second.route.agent.id);
  assert.equal(first.route.workspace.id, second.route.workspace.id);
  assert.notEqual(first.route.environment.id, second.route.environment.id);
});

test("project precedes team and default, then priority; equally ranked rules fail closed", () => {
  const settings = config();
  settings.intakeRules.push({
    ...settings.intakeRules[0],
    id: "team",
    priority: 1000,
    match: { team: "team-a" },
  });
  settings.intakeRules.push({
    ...settings.intakeRules[0],
    id: "default",
    priority: 2000,
    match: {},
  });
  const router = new DeterministicRoutingPolicy();
  const selected = router.resolve(event(), settings);
  assert.equal(selected.outcome === "routed" && selected.route.ruleId, "alpha");
  settings.intakeRules.push({ ...settings.intakeRules[0], id: "tie" });
  assert.match(JSON.stringify(router.resolve(event(), settings)), /Ambiguous/);
  settings.intakeRules.at(-1)!.priority++;
  const priority = router.resolve(event(), settings);
  assert.equal(priority.outcome === "routed" && priority.route.ruleId, "tie");
});

test("missing mapping cannot infer repository from untrusted prompt or single configured workspace", () => {
  const settings = config();
  settings.intakeRules = [];
  settings.workspaces = [settings.workspaces[0]];
  assert.equal(
    new DeterministicRoutingPolicy().resolve(
      event({ input: "repo: https://example.com/alpha.git" }),
      settings,
    ).outcome,
    "unroutable",
  );
});

test("duplicate events append once; later events retain immutable work identity and selected definitions", () => {
  const repository = new MemoryIngestionRepository();
  const settings = config();
  let id = 0;
  const ingest = new IngestEvent(memoryStores(repository), settings, () => `id-${++id}`);
  const first = ingest.execute(event());
  assert.equal(ingest.execute(event({ id: "retry" })).duplicate, true);
  settings.profiles[0].coordinator = "other";
  settings.agents[0].runtime = "changed";
  settings.intakeRules = [];
  const updated = new IngestEvent(memoryStores(repository), settings, () => `id-${++id}`);
  const next = updated.execute(
    event({
      id: "next",
      providerEventId: "next",
      eventType: "input.received",
      context: {},
      resource: { provider: "linear", type: "issue", id: "stable-uuid", display: "RENAMED-2" },
    }),
  );
  assert.equal(next.record.workId, first.record.workId);
  assert.equal(repository.works.length, 1);
  assert.equal(repository.sessions.length, 1);
  assert.deepEqual(
    repository.inputs.map((item) => item.sequence),
    [1, 2],
  );
  assert.equal(repository.works[0].route.agent.runtime, "runtime-x");
  assert.match(next.record.reason, /pinned profile alpha@1/);
  assert.equal(repository.works[0].route.workspace.id, "alpha");
  assert.equal(repository.works[0].route.workspace.version, 1);
});

test("unknown subscriptions, missing rules and closed work have auditable outcomes without extra inputs", () => {
  const repository = new MemoryIngestionRepository();
  let id = 0;
  const ingest = new IngestEvent(memoryStores(repository), config(), () => `id-${++id}`);
  assert.equal(ingest.execute(event({ eventType: "unsubscribed" })).record.status, "ignored");
  assert.equal(
    ingest.execute(event({ id: "second", providerEventId: "second", context: {} })).record.status,
    "unroutable",
  );
  assert.equal(
    ingest.execute(event({ id: "third", providerEventId: "third", eventType: "input.received" }))
      .record.reason,
    "Event cannot create work",
  );
  ingest.execute(event({ id: "fourth", providerEventId: "fourth" }));
  forceStatus(repository.works[0], "completed");
  assert.equal(
    ingest.execute(event({ id: "fifth", providerEventId: "fifth" })).record.status,
    "ignored",
  );
  assert.equal(repository.inputs.length, 1);
  assert.equal(repository.events.length, 5);
});

test("provider-neutral extension uses same policies with fake inbound/provider/runtime/backend keys", () => {
  const settings = config();
  settings.integrations.push({
    ...settings.integrations[0],
    id: "telegram-main",
    provider: "telegram",
  });
  settings.intakeRules.push({
    ...settings.intakeRules[0],
    id: "telegram-rule",
    integrationId: "telegram-main",
  });
  const router = new DeterministicRoutingPolicy();
  const first = router.resolve(event(), settings);
  const other = router.resolve(
    event({
      provider: "telegram",
      integrationId: "telegram-main",
      resource: { provider: "telegram", type: "thread", id: "thread" },
    }),
    settings,
  );
  assert.equal(first.outcome, "routed");
  assert.equal(other.outcome, "routed");
  if (first.outcome !== "routed" || other.outcome !== "routed") throw new Error("Missing route");
  assert.deepEqual(first.route.agent, other.route.agent);
  assert.deepEqual(first.route.workspace, other.route.workspace);
  assert.deepEqual(first.route.environment, other.route.environment);
});

test("failed input write rolls back inbox, work and initial session", () => {
  const repository = new MemoryIngestionRepository();
  repository.appendInput = () => {
    throw new Error("write failed");
  };
  assert.throws(
    () => new IngestEvent(memoryStores(repository), config(), () => "id").execute(event()),
    /write failed/,
  );
  assert.equal(repository.works.length + repository.sessions.length + repository.events.length, 0);
});
