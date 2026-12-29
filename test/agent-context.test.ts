import assert from "node:assert/strict";
import test from "node:test";
import {
  skillFiles,
  skillIndex,
  trustedAgentContext,
  workProgressContext,
  type AgentRunRequest,
} from "@overlord/core/application";

const request = (overrides: { capabilities?: string[]; verifications?: unknown } = {}) =>
  ({
    work: {
      resource: { provider: "manual", type: "request", id: "r1" },
      route: {
        repositoryHints: ["acme/app"],
        environment: { capabilities: overrides.capabilities ?? ["exec"] },
      },
      verifications: overrides.verifications ?? undefined,
    },
  }) as unknown as AgentRunRequest;

test("context sections appear only for capabilities that exist", () => {
  const bare = trustedAgentContext(request());
  assert.match(bare, /No external service MCP is configured/);
  assert.doesNotMatch(bare, /playwright|run_verification/);
  assert.doesNotMatch(bare, /gh pr create/);

  const full = trustedAgentContext(request({ capabilities: ["exec", "browser"] }), {
    githubCredentialsUrl: "http://x",
    mcpServers: [{ name: "linear", url: "http://y", instructions: "Linear MCP is connected." }],
    toolNames: ["run_verification"],
  });
  assert.match(full, /GitHub: native git/);
  assert.match(full, /Linear MCP is connected/);
  assert.match(full, /playwright MCP/);
  assert.match(full, /call run_verification/);
  assert.doesNotMatch(full, /No external service MCP/);
  // Layered and compact: capability-free base stays much smaller than the full prompt.
  assert.ok(bare.length < full.length);
});

test("the system context is stable across turns; task state travels with the turn", () => {
  const first = trustedAgentContext(request());
  const later = trustedAgentContext(request({ verifications: [{ command: "npm test" }] }));
  assert.equal(first, later, "a snapshotted system prompt never goes stale");
  assert.doesNotMatch(first, /Persisted work progress/);
  assert.match(
    workProgressContext(request({ verifications: [{ command: "npm test" }] })),
    /"command":"npm test"/,
  );
});

test("skills become validated SKILL.md files and a prompt index for runtimes without them", () => {
  const files = skillFiles([
    {
      id: "bugfix",
      description: "Fix bugs\nsafely",
      body: "Write a failing test.",
      relevant: true,
    },
    { id: "docs", description: "Docs changes", body: "Keep it short." },
  ]);
  assert.equal(files[0].path, "bugfix/SKILL.md");
  assert.match(
    files[0].content,
    /^---\nname: bugfix\ndescription: "RELEVANT TO THIS REQUEST\. Fix bugs safely"\n---\nWrite a failing test\./,
  );
  assert.doesNotMatch(files[1].content, /RELEVANT/);
  assert.throws(
    () => skillFiles([{ id: "../evil", description: "x", body: "x" }]),
    /Invalid skill id/,
  );
  assert.throws(() => skillFiles([{ id: "a/b", description: "x", body: "x" }]), /Invalid skill id/);

  const withCompanions = skillFiles([
    {
      id: "prototype",
      description: "d",
      body: "See [LOGIC.md](LOGIC.md)",
      assigned: true,
      files: [{ path: "refs/UI.md", content: "ui" }],
    },
  ]);
  assert.deepEqual(
    withCompanions.map((file) => file.path),
    ["prototype/SKILL.md", "prototype/refs/UI.md"],
  );
  assert.match(withCompanions[0].content, /description: "ASSIGNED TO THIS AGENT\. d"/);
  for (const path of ["../x.md", "/etc/x", "SKILL.md", "a/../b.md"])
    assert.throws(
      () => skillFiles([{ id: "s", description: "d", body: "b", files: [{ path, content: "c" }] }]),
      /Invalid skill file path/,
      path,
    );

  const index = skillIndex(
    [{ id: "bugfix", description: "Fix bugs", body: "b", relevant: true }],
    "/h/skills",
  );
  assert.match(
    index,
    /bugfix \[relevant to this request: read first\]: Fix bugs \(\/h\/skills\/bugfix\/SKILL\.md\)/,
  );
  assert.equal(skillIndex([], "/h"), "");
});
