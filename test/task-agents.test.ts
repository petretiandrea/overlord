import assert from "node:assert/strict";
import test from "node:test";
import type { Profile, RegistryAgent, Work } from "@overlord/core/domain";
import { agentRefProblem, assignableAgents, planAgentProblem } from "../src/task-agents.js";

const agent = (state: RegistryAgent["state"], role = "reviewer"): RegistryAgent => ({
  kind: "agent",
  id: "rev",
  version: 1,
  state,
  name: "Reviewer",
  role,
  runtime: "claude",
  instructions: "Review",
  capabilities: [],
  skills: [],
  tools: [],
});
const registry = (entity?: RegistryAgent) => ({ get: () => entity });
const profile = (allowedAgents: string[]): Profile => ({
  id: "p",
  version: 1,
  name: "P",
  autonomy: {},
  allowedAgents,
  coordinator: "planner",
  defaultEnvironment: "docker",
});
const ref = { id: "rev", version: 1 };

test("a Task may use a registry agent only when it is active and the Profile allows it", () => {
  assert.match(agentRefProblem(ref, registry(), profile(["rev"]))!, /Unknown agent/);
  assert.match(agentRefProblem(ref, registry(agent("draft")), profile(["rev"]))!, /draft/);
  assert.match(agentRefProblem(ref, registry(agent("retired")), profile(["rev"]))!, /retired/);
  assert.match(agentRefProblem(ref, registry(agent("active")), undefined)!, /no stored Profile/);
  assert.match(
    agentRefProblem(ref, registry(agent("active")), profile([]))!,
    /does not allow agent rev/,
  );
  assert.equal(agentRefProblem(ref, registry(agent("active")), profile(["rev"])), null);
  assert.equal(
    agentRefProblem(ref, registry(agent("active")), profile(["reviewer"])),
    null,
    "a Profile may allow a role instead of an id",
  );
});

test("a plan edit is checked for every agent it assigns", () => {
  const work = { route: { profileId: "p" } } as unknown as Work;
  const operations = [
    { op: "add_task" as const, id: "a", title: "A" },
    { op: "set_agent" as const, id: "a", agentRef: ref },
    { op: "set_agent" as const, id: "a", agentRef: null },
  ];
  assert.match(
    planAgentProblem(operations, work, registry(agent("active")), () => profile([]))!,
    /does not allow/,
  );
  assert.equal(
    planAgentProblem(operations, work, registry(agent("active")), () => profile(["rev"])),
    null,
  );
  assert.equal(
    planAgentProblem([{ op: "add_task", id: "b", title: "B" }], work, registry(), () => undefined),
    null,
    "an edit that assigns no agent needs nothing",
  );
});

test("the planner sees the newest active version of each agent the Profile allows", () => {
  const versions: RegistryAgent[] = [
    { ...agent("retired"), model: "haiku" },
    { ...agent("active"), version: 2, model: "opus", effort: "high" },
    { ...agent("draft"), version: 3 },
    { ...agent("active", "coder"), id: "planner" },
    { ...agent("active", "writer"), id: "other" },
    { ...agent("retired"), id: "gone" },
  ];
  const all = { list: () => versions };
  assert.deepEqual(
    assignableAgents(all, profile(["reviewer"])).map(({ id, version, model, effort }) => [
      id,
      version,
      model,
      effort,
    ]),
    [
      ["rev", 2, "opus", "high"],
      ["planner", 1, undefined, undefined],
    ],
  );
  assert.ok(!("instructions" in assignableAgents(all, profile(["rev"]))[0]));
  assert.deepEqual(assignableAgents(all, undefined), []);
});
