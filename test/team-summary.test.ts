import assert from "node:assert/strict";
import test from "node:test";
import { teamSummary, teamStepReady } from "../ui/src/team.js";

test("a Team reads as a few plain sentences", () => {
  assert.equal(
    teamSummary({
      coordinator: "Codex coordinator",
      specialists: ["Reviewer", "Writer"],
      environment: "node-22-docker",
      autonomy: {},
      maxParallelTasks: 3,
      budget: { maxCostUsd: 10, maxMinutes: 90 },
    }),
    "Codex coordinator leads and may hand single Tasks to Reviewer and Writer. " +
      "They work in node-22-docker, up to 3 Tasks at once. A Work may use up to $10 and 90 minutes. " +
      "You decide: plan and merge.",
  );
});

test("the summary follows what the owner turns on and off", () => {
  const base = { specialists: [], environment: "e", autonomy: {} };
  assert.match(teamSummary(base), /^The coordinator leads and works alone\. They work in e\./);
  assert.match(
    teamSummary({ ...base, autonomy: { requirements: "approve", plan: "off", merge: "approve" } }),
    /You decide: requirements and merge\. Skipped: plan\.$/,
  );
  assert.match(
    teamSummary({ ...base, autonomy: { plan: "auto", merge: "off" } }),
    /Nothing waits for you\. Skipped: merge\.$/,
  );
  assert.match(
    teamSummary({ specialists: [], autonomy: {} }),
    /No environment is chosen yet\./,
    "an unfinished Team still reads",
  );
});

test("one parallel Task reads as singular", () => {
  const text = teamSummary({
    coordinator: "Codex",
    specialists: [],
    environment: "node-22",
    autonomy: {},
    maxParallelTasks: 1,
  });
  assert.match(text, /up to 1 Task at once/);
});

test("a Team form step is ready once it has what it needs", () => {
  const empty = { id: "", name: "", coordinator: "", defaultEnvironment: "" };
  assert.equal(teamStepReady(0, empty), false);
  assert.equal(
    teamStepReady(0, { ...empty, id: "careful", name: "Careful", coordinator: "planner" }),
    true,
  );
  assert.equal(teamStepReady(1, empty), false);
  assert.equal(teamStepReady(1, { ...empty, defaultEnvironment: "docker" }), true);
  assert.equal(teamStepReady(2, empty), true, "approvals and limits have defaults");
});
