import { builtinRuntimes } from "../src/runtimes.js";
import assert from "node:assert/strict";
import test from "node:test";
import {
  RegistryError,
  findAgents,
  latestActive,
  resolveAgent,
  transitionState,
  validateEntity,
  type RegistryAgent,
  type RegistrySkill,
  type RegistryTool,
} from "@overlord/core/domain";

const agentDef = (overrides: Record<string, unknown> = {}) => ({
  kind: "agent",
  id: "reviewer",
  name: "Reviewer",
  role: "review",
  runtime: "claude",
  instructions: "Review the diff.",
  capabilities: ["code-review"],
  skills: [{ id: "checklist" }],
  tools: [{ id: "github", version: 2 }],
  ...overrides,
});
const fails = (code: string, run: () => unknown) =>
  assert.throws(run, (error) => error instanceof RegistryError && error.code === code);
const at = <T extends { version: number; state: string }>(
  entity: T,
  version: number,
  state: string,
) => ({ ...entity, version, state }) as T;

test("an agent definition validates into a draft with latest as the default reference", () => {
  const agent = validateEntity(agentDef(), builtinRuntimes) as RegistryAgent;
  assert.deepEqual([agent.kind, agent.version, agent.state], ["agent", 1, "draft"]);
  assert.deepEqual(agent.skills, [{ id: "checklist", version: "latest" }]);
  assert.deepEqual(agent.tools, [{ id: "github", version: 2 }]);
});

test("invalid definitions are rejected, including unknown fields and bad references", () => {
  fails("invalid", () => validateEntity(null));
  fails("invalid", () => validateEntity({ kind: "robot" }));
  fails("invalid", () => validateEntity(agentDef({ id: "Bad Id" }), builtinRuntimes));
  fails("invalid", () => validateEntity(agentDef({ runtime: "gpt" }), builtinRuntimes));
  fails("invalid", () => validateEntity(agentDef({ extra: 1 }), builtinRuntimes));
  fails("invalid", () =>
    validateEntity(agentDef({ skills: [{ id: "x", version: 0 }] }), builtinRuntimes),
  );
  fails("invalid", () => validateEntity(agentDef({ instructions: 1 }), builtinRuntimes));
  // An agent may have no instructions of its own, like the default one.
  const bare = validateEntity(agentDef({ instructions: " " }), builtinRuntimes) as RegistryAgent;
  assert.equal(bare.instructions, "");
});

test("skills and tools validate; MCP servers need exactly one launcher and no secret values", () => {
  const skill = validateEntity({
    kind: "skill",
    id: "checklist",
    name: "Checklist",
    description: "d",
    body: "b",
  });
  assert.equal(skill.kind, "skill");
  assert.equal((skill as { match?: string }).match, undefined);
  const playbook = validateEntity({
    kind: "skill",
    id: "bugfix",
    name: "Bugfix",
    description: "d",
    body: "b",
    match: "\\b(bug|fix)\\b",
  });
  assert.equal((playbook as { match?: string }).match, "\\b(bug|fix)\\b");
  for (const match of ["(", "", "x".repeat(301)])
    fails("invalid", () =>
      validateEntity({ kind: "skill", id: "p", name: "P", description: "d", body: "b", match }),
    );
  const mcp = { kind: "tool", id: "github", name: "GitHub", toolKind: "mcp" };
  const ok = validateEntity({
    ...mcp,
    server: { command: "npx", args: ["x"], envRefs: ["GITHUB_TOKEN"] },
  }) as RegistryTool;
  assert.deepEqual(ok.server, { command: "npx", args: ["x"], envRefs: ["GITHUB_TOKEN"] });
  fails("invalid", () => validateEntity({ ...mcp, server: { command: "npx", url: "https://x" } }));
  fails("invalid", () => validateEntity({ ...mcp, server: {} }));
  fails("secret_value", () =>
    validateEntity({ ...mcp, server: { url: "https://x", envRefs: ["TOKEN=abc"] } }),
  );
  fails("invalid", () =>
    validateEntity({
      kind: "tool",
      id: "t",
      name: "T",
      toolKind: "overlord",
      server: { url: "https://x" },
    }),
  );
});

test("a skill keeps its provenance and text files next to it, and rejects unsafe ones", () => {
  const skill = {
    kind: "skill",
    id: "prototype",
    name: "Prototype",
    description: "d",
    body: "b",
    source: { repo: "mattpocock/skills", ref: "main", commit: "a".repeat(40), path: "skills/p" },
    files: [{ path: "LOGIC.md", content: "logic" }],
  };
  const parsed = validateEntity(skill) as RegistrySkill;
  assert.equal(parsed.source?.repo, "mattpocock/skills");
  assert.deepEqual(parsed.files, [{ path: "LOGIC.md", content: "logic" }]);
  const bad = (patch: object) => () => validateEntity({ ...skill, ...patch });
  for (const path of ["../x.md", "/x.md", "SKILL.md", "skill.md", "a.sh", "a/b/c/d.md"])
    assert.throws(bad({ files: [{ path, content: "c" }] }), /Invalid file path/, path);
  assert.throws(
    bad({
      files: [
        { path: "a.md", content: "c" },
        { path: "a.md", content: "c" },
      ],
    }),
    /Invalid file path/,
  );
  assert.throws(
    bad({ files: [{ path: "a.md", content: "x".repeat(100_001) }] }),
    /Invalid content/,
  );
  assert.throws(bad({ source: { ...skill.source, commit: "main" } }), /Invalid source/);
  assert.throws(bad({ source: { ...skill.source, repo: "not a repo" } }), /Invalid source/);
  assert.throws(bad({ source: { ...skill.source, extra: 1 } }), /Unknown field source\.extra/);
});

test("states move draft to active to retired and never back", () => {
  assert.equal(transitionState("draft", "active"), "active");
  assert.equal(transitionState("active", "retired"), "retired");
  assert.equal(transitionState("draft", "retired"), "retired");
  fails("invalid_transition", () => transitionState("retired", "active"));
  fails("invalid_transition", () => transitionState("active", "draft"));
});

test("latest active picks the newest active version only", () => {
  const skill = validateEntity({
    kind: "skill",
    id: "s",
    name: "S",
    description: "d",
    body: "b",
  }) as RegistrySkill;
  const versions = [at(skill, 1, "retired"), at(skill, 2, "active"), at(skill, 3, "draft")];
  assert.equal(latestActive(versions, "s")?.version, 2);
  assert.equal(latestActive(versions, "other"), undefined);
});

test("references resolve at start: latest to the newest active, pinned versions must exist and not be drafts", () => {
  const agent = validateEntity(agentDef(), builtinRuntimes) as RegistryAgent;
  const skill = validateEntity({
    kind: "skill",
    id: "checklist",
    name: "C",
    description: "d",
    body: "b",
  }) as RegistrySkill;
  const tool = validateEntity({
    kind: "tool",
    id: "github",
    name: "G",
    toolKind: "overlord",
  }) as RegistryTool;
  const skills = [at(skill, 1, "retired"), at(skill, 2, "active")];
  const resolved = resolveAgent(agent, skills, [at(tool, 2, "active")]);
  assert.deepEqual([resolved.skills[0].version, resolved.tools[0].version], [2, 2]);
  fails("reference_not_active", () => resolveAgent(agent, skills, [at(tool, 2, "draft")]));
  fails("unknown_reference", () => resolveAgent(agent, skills, [at(tool, 1, "active")]));
  fails("unknown_reference", () =>
    resolveAgent(agent, [at(skill, 1, "retired")], [at(tool, 2, "active")]),
  );
  const server = {
    ...tool,
    toolKind: "mcp" as const,
    server: { url: "https://x", args: [], envRefs: [] },
  };
  fails("unsupported_tool", () => resolveAgent(agent, skills, [at(server, 2, "active")]));
  const pinned = { ...agent, skills: [{ id: "checklist", version: 1 as const }] };
  assert.equal(resolveAgent(pinned, skills, [at(tool, 2, "active")]).skills[0].state, "retired");
});

test("agents are found by role, capability and runtime among active versions", () => {
  const base = validateEntity(agentDef(), builtinRuntimes) as RegistryAgent;
  const agents = [
    at(base, 1, "retired"),
    at(base, 2, "active"),
    at(
      { ...base, id: "builder", role: "build", runtime: "codex" as const, capabilities: ["edit"] },
      1,
      "active",
    ),
    at({ ...base, id: "draft-one" }, 1, "draft"),
  ];
  assert.deepEqual(
    findAgents(agents, {}).map((a) => a.id),
    ["builder", "reviewer"],
  );
  assert.deepEqual(
    findAgents(agents, { role: "review" }).map((a) => [a.id, a.version]),
    [["reviewer", 2]],
  );
  assert.deepEqual(
    findAgents(agents, { runtime: "codex" }).map((a) => a.id),
    ["builder"],
  );
  assert.deepEqual(findAgents(agents, { capability: "code-review", role: "build" }), []);
});
