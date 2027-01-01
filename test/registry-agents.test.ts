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

test("an agent that lists an MCP tool fails its Task instead of running without the server", async () => {
  const mcp: RegistryTool = {
    kind: "tool",
    id: "docs",
    version: 1,
    state: "active",
    name: "Docs",
    toolKind: "mcp",
    server: { url: "https://x", args: [], envRefs: [] },
  };
  const entity = { ...agent("active"), tools: [{ id: "docs", version: 1 }] };
  const instructions = new RegistryInstructions({
    get: () => entity,
    list: (kind) => (kind === "skill" ? [skill] : [mcp]),
  });
  const pinned = { route: { agent: registryAgentDefinition(entity) } } as unknown as Work;
  await assert.rejects(instructions.skills(pinned, new AbortController().signal), {
    failureClass: "unsupported_capability",
    message: /MCP tools are not delivered/,
  });
});

test("instructions are the agent's text; its skills arrive as on-demand skills with their files", async () => {
  const withFiles: RegistrySkill = { ...skill, files: [{ path: "LOGIC.md", content: "logic" }] };
  const instructions = new RegistryInstructions({
    get: () => agent("active"),
    list: (kind) => (kind === "skill" ? [withFiles] : []),
  });
  const pinned = registryAgentDefinition(agent("active"));
  const viaRegistry = { route: { agent: pinned } } as unknown as Work;
  const signal = new AbortController().signal;
  assert.equal(
    await instructions.load(viaRegistry, signal),
    "Review the diff.",
    "a skill is not pasted into the instructions",
  );
  assert.deepEqual(await instructions.skills(viaRegistry, signal), [
    {
      id: "style",
      version: 1,
      description: "d",
      body: "Prefer small functions.",
      assigned: true,
      files: [{ path: "LOGIC.md", content: "logic" }],
    },
  ]);
  for (const instructionsRef of ["x.md", "registry:rev:9"]) {
    const other = { route: { agent: { ...pinned, instructionsRef } } } as unknown as Work;
    await assert.rejects(instructions.load(other, signal), /Pinned registry agent unavailable/);
  }
});

test("a latest skill follows its newest active version and is dropped once retired; a pinned one stays", async () => {
  const version = (n: number, state: RegistrySkill["state"]): RegistrySkill => ({
    ...skill,
    version: n,
    state,
    body: `v${n}`,
  });
  const given = async (ref: number | "latest", skills: RegistrySkill[]) => {
    const entity: RegistryAgent = { ...agent("active"), skills: [{ id: "style", version: ref }] };
    const work = { route: { agent: registryAgentDefinition(entity) } } as unknown as Work;
    const instructions = new RegistryInstructions({ get: () => entity, list: () => skills });
    return (await instructions.skills(work, new AbortController().signal)).map((s) => s.body);
  };
  const history = [version(1, "active"), version(2, "active"), version(3, "draft")];
  assert.deepEqual(await given("latest", history), ["v2"]);
  assert.deepEqual(await given("latest", [version(1, "retired")]), []);
  assert.deepEqual(await given(1, [version(1, "retired")]), ["v1"]);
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
    { id: "bugfix", version: 2, match: "bug|fix", description: "d", instructions: "bugfix v2" },
  ]);
});
