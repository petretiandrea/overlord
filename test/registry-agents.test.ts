import assert from "node:assert/strict";
import test from "node:test";
import type {
  Profile,
  RegistryAgent,
  RegistrySkill,
  RegistryTool,
  Task,
  Work,
} from "@overlord/core/domain";
import {
  RegistryInstructions,
  registryAgentDefinition,
  registryPlaybooks,
  taskAgent,
} from "../src/registry-agents.js";

const skill: RegistrySkill = {
  kind: "skill",
  id: "style",
  version: 1,
  state: "active",
  name: "Style",
  description: "d",
  body: "Prefer small functions.",
};
const agent = (state: RegistryAgent["state"]): RegistryAgent => ({
  kind: "agent",
  id: "rev",
  version: 2,
  state,
  name: "Reviewer",
  role: "reviewer",
  runtime: "claude",
  model: "opus",
  effort: "high",
  instructions: "Review the diff.",
  capabilities: ["review"],
  skills: [{ id: "style", version: 1 }],
  tools: [],
});
const registry = (entity?: RegistryAgent) => ({
  get: () => entity,
  list: (kind: "skill" | "tool"): (RegistrySkill | RegistryTool)[] =>
    kind === "skill" ? [skill] : [],
});
const profile = (allowedAgents: string[]) =>
  ({ id: "p", coordinator: "planner", allowedAgents }) as unknown as Profile;
const work = { route: { profileId: "p" } } as unknown as Work;
const task = (withAgent = true) =>
  ({ id: "t", ...(withAgent && { agentRef: { id: "rev", version: 2 } }) }) as unknown as Task;

test("a registry agent becomes the definition the runtimes already understand", () => {
  assert.deepEqual(registryAgentDefinition(agent("active")), {
    id: "rev",
    name: "Reviewer",
    version: 2,
    runtime: "claude",
    instructionsRef: "registry:rev:2",
    capabilities: ["review"],
    settings: { model: "opus", effort: "high" },
  });
});

test("a Task without an agent keeps the Work's; a draft, missing or disallowed one fails", () => {
  const resolve = (entity: RegistryAgent | undefined, allowed: string[]) =>
    taskAgent(registry(entity), () => profile(allowed))(work, task());
  assert.equal(taskAgent(registry(), () => profile([]))(work, task(false)), undefined);
  assert.equal(resolve(agent("active"), ["rev"])!.id, "rev");
  assert.equal(resolve(agent("retired"), ["rev"])!.id, "rev", "a retired version still finishes");
  assert.throws(() => resolve(agent("draft"), ["rev"]), /cannot be used/);
  assert.throws(() => resolve(undefined, ["rev"]), /cannot be used/);
  assert.throws(() => resolve(agent("active"), []), /cannot be used/);
});

test("registry instructions are the agent's text; its skills arrive as on-demand skills with their files", async () => {
  const base = { load: async () => "from base" };
  const instructions = new RegistryInstructions(base, registry(agent("active")));
  const viaRegistry = {
    route: { agent: registryAgentDefinition(agent("active")) },
  } as unknown as Work;
  const text = await instructions.load(viaRegistry, new AbortController().signal);
  assert.equal(text, "Review the diff.", "a skill is not pasted into the instructions");
  const withFiles: RegistrySkill = { ...skill, files: [{ path: "LOGIC.md", content: "logic" }] };
  const skills = await new RegistryInstructions(
    { load: async () => "", skills: async () => [{ id: "style", description: "x", body: "old" }] },
    { get: () => agent("active"), list: (kind) => (kind === "skill" ? [withFiles] : []) },
  ).skills(viaRegistry, new AbortController().signal);
  assert.deepEqual(skills, [
    {
      id: "style",
      description: "d",
      body: "Prefer small functions.",
      assigned: true,
      files: [{ path: "LOGIC.md", content: "logic" }],
    },
  ]);
  const plain = {
    route: { agent: { ...registryAgentDefinition(agent("active")), instructionsRef: "x.md" } },
  } as unknown as Work;
  assert.equal(await instructions.load(plain, new AbortController().signal), "from base");
  const tampered = {
    route: {
      agent: { ...registryAgentDefinition(agent("active")), instructionsRef: "registry:rev:9" },
    },
  } as unknown as Work;
  await assert.rejects(
    instructions.load(tampered, new AbortController().signal),
    /Pinned registry agent unavailable/,
  );
});

test("an agent that is not in the registry gets the newest active version of the skills it lists", async () => {
  const version = (n: number, state: RegistrySkill["state"], body: string): RegistrySkill => ({
    ...skill,
    version: n,
    state,
    body,
  });
  const instructions = new RegistryInstructions(
    { load: async () => "", skills: async () => [{ id: "style", description: "x", body: "base" }] },
    {
      get: () => undefined,
      list: (kind) =>
        kind === "skill"
          ? [version(1, "active", "old"), version(2, "active", "new"), version(3, "draft", "draft")]
          : [],
    },
  );
  const work = (skills?: string[]) =>
    ({
      route: {
        agent: { id: "default", instructionsRef: "shared:default:1", ...(skills && { skills }) },
      },
    }) as unknown as Work;
  const signal = new AbortController().signal;
  const given = await instructions.skills(work(["style", "gone"]), signal);
  assert.deepEqual(
    given.map((s) => [s.id, s.body, s.assigned]),
    [["style", "new", true]],
    "the newest active version wins, a skill that is not active is left out, and an assigned skill replaces a playbook",
  );
  assert.deepEqual(
    (await instructions.skills(work(), signal)).map((s) => s.body),
    ["base"],
    "without skills the base's are all there is",
  );
});

test("playbooks are the newest active skills that have a match", () => {
  const playbook = (id: string, version: number, state: RegistrySkill["state"], match?: string) =>
    ({
      ...skill,
      id,
      version,
      state,
      ...(match && { match }),
      body: `${id} v${version}`,
    }) as RegistrySkill;
  const list = [
    playbook("bugfix", 1, "active", "bug"),
    playbook("bugfix", 2, "active", "bug|fix"),
    playbook("bugfix", 3, "draft", "never"),
    playbook("old", 1, "retired", "old"),
    playbook("plain", 1, "active"),
  ];
  assert.deepEqual(registryPlaybooks({ list: () => list }), [
    { id: "bugfix", match: "bug|fix", description: "d", instructions: "bugfix v2" },
  ]);
});
