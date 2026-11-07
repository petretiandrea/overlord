import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { RuntimeAgentTools } from "../src/runtime-agent-tools.js";

test("runtime tools queue one policy-gated request and revoke lease", async () => {
  const tools = new RuntimeAgentTools();
  try {
    const lease = await tools.open({ projectId: "project", prompt: "implement" });
    const url = lease.url.replace("host.docker.internal", "127.0.0.1");
    let nextId = 0;
    const request = (method: string, params?: object, token = lease.token) =>
      fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++nextId, method, params }),
      });
    assert.equal((await request("tools/list", {}, "wrong")).status, 401);
    await request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "1" },
    });
    const listed = await (await request("tools/list", {})).json();
    assert.deepEqual(
      listed.result.tools.map((tool: { name: string }) => tool.name),
      ["list_repositories", "attach_repository", "create_runtime", "attach_runtime"],
    );
    const before = await (
      await request("tools/call", { name: "attach_runtime", arguments: {} })
    ).json();
    assert.equal(JSON.parse(before.result.content[0].text).status, "rejected");
    const created = await (
      await request("tools/call", {
        name: "create_runtime",
        arguments: { title: "Implement", description: "Build feature" },
      })
    ).json();
    assert.equal(JSON.parse(created.result.content[0].text).status, "queued");
    assert.deepEqual(lease.request(), {
      kind: "project-execution",
      title: "Implement",
      description: "Build feature",
    });
    const attached = await (
      await request("tools/call", { name: "attach_runtime", arguments: {} })
    ).json();
    assert.equal(JSON.parse(attached.result.content[0].text).status, "pending");
    lease.close();
    assert.equal((await request("tools/list", {})).status, 401);
  } finally {
    await tools.close();
  }
});

test("repo-less runtime attaches multiple GitHub App repositories to one workspace", async () => {
  const root = mkdtempSync(join(tmpdir(), "overlord-runtime-repositories-"));
  const workspace = join(root, "workspace");
  const credentialOutput = join(root, "output");
  mkdirSync(workspace);
  mkdirSync(credentialOutput);
  const repositories = ["client", "template"].map((name) => {
    const source = join(root, name);
    mkdirSync(source);
    execFileSync("git", ["init", "-b", "main", source]);
    writeFileSync(join(source, "README.md"), name);
    execFileSync("git", ["-C", source, "add", "README.md"]);
    execFileSync("git", [
      "-C",
      source,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      "init",
    ]);
    return { fullName: `acme/${name}`, cloneUrl: source, defaultBranch: "main" };
  });
  const attached: { repository: string; checkoutPath: string; branch: string | null }[] = [];
  const tools = new RuntimeAgentTools(
    {
      async listRepositories() {
        return repositories;
      },
      async environment() {
        return { ...process.env };
      },
      async lease(repository) {
        return {
          token: `test-token-${repository.split(/[\\/]/).at(-1)}`,
          expiresAt: Date.now() + 60_000,
        };
      },
    },
    undefined,
    0,
    (_workspace, repository, checkoutPath, branch) => {
      attached.push({ repository, checkoutPath, branch });
    },
  );
  try {
    const lease = await tools.open({ prompt: "Compare repositories", workspace }, credentialOutput);
    const url = lease.url.replace("host.docker.internal", "127.0.0.1");
    const call = async (name: string, args: object) => {
      const response = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${lease.token}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      });
      const body = await response.json();
      return JSON.parse(body.result.content[0].text);
    };
    assert.deepEqual((await call("list_repositories", {})).repositories, [
      "acme/client",
      "acme/template",
    ]);
    for (const repo of repositories) {
      assert.deepEqual(await call("attach_repository", { repository: repo.fullName }), {
        status: "attached",
        path: `/workspace/repositories/${repo.fullName}`,
      });
      assert.equal(
        readFileSync(
          join(workspace, "repositories", ...repo.fullName.split("/"), "README.md"),
          "utf8",
        ),
        repo.fullName.split("/")[1],
      );
    }
    assert.equal(attached.length, 2);
    assert.ok(
      attached.every(
        (entry) =>
          entry.branch?.startsWith("overlord/") &&
          entry.checkoutPath.startsWith("/workspace/repositories/"),
      ),
    );
    const credentialMap = readFileSync(join(credentialOutput, "github-auth", "map"), "utf8");
    assert.match(credentialMap, /acme\/client token-[a-f0-9]{64}/);
    assert.match(credentialMap, /acme\/template token-[a-f0-9]{64}/);
    assert.equal(
      (await call("attach_repository", { repository: "acme/unavailable" })).status,
      "rejected",
    );
    lease.close();
    const mapped = await tools.open({ projectId: "project", prompt: "Compare", workspace });
    const mappedResponse = await fetch(mapped.url.replace("host.docker.internal", "127.0.0.1"), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${mapped.token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "attach_repository", arguments: { repository: "acme/client" } },
      }),
    });
    const mappedBody = await mappedResponse.json();
    assert.equal(JSON.parse(mappedBody.result.content[0].text).status, "attached");
    mapped.close();
  } finally {
    await tools.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("runtime tool reports attached generic workspace without mapped project", async () => {
  const tools = new RuntimeAgentTools();
  try {
    const lease = await tools.open({ prompt: "implement" });
    const response = await fetch(lease.url.replace("host.docker.internal", "127.0.0.1"), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${lease.token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "create_runtime", arguments: { title: "Implement", description: "Work" } },
      }),
    });
    const result = await response.json();
    assert.equal(JSON.parse(result.result.content[0].text).status, "attached");
    assert.equal(lease.request(), undefined);
    lease.close();
  } finally {
    await tools.close();
  }
});

test("runtime capability survives process restart and retains queued request", async () => {
  const root = mkdtempSync(join(tmpdir(), "overlord-runtime-recovery-"));
  const output = join(root, "workspaces", ".conversation-output", "run-1");
  mkdirSync(output, { recursive: true });
  const first = new RuntimeAgentTools(undefined, root);
  let recovered: RuntimeAgentTools | undefined;
  try {
    const lease = await first.open(
      { projectId: "project", prompt: "Build", runId: "run-1" },
      output,
    );
    assert.equal(
      readFileSync(join(root, "capability-leases", "runtime-run-1.json"), "utf8").includes(
        lease.token,
      ),
      true,
    );
    assert.equal(existsSync(join(output, "runtime-lease.json")), false);
    const url = lease.url.replace("host.docker.internal", "127.0.0.1");
    const response = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${lease.token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "create_runtime", arguments: { title: "Build", description: "Feature" } },
      }),
    });
    assert.equal(response.status, 200);
    await first.close();
    recovered = new RuntimeAgentTools(undefined, root);
    await recovered.recoverLeases();
    const resumed = await recovered.open(
      { projectId: "project", prompt: "Build", runId: "run-1" },
      output,
    );
    assert.equal(resumed.token, lease.token);
    assert.deepEqual(resumed.request(), {
      kind: "project-execution",
      title: "Build",
      description: "Feature",
    });
    resumed.close();
  } finally {
    await recovered?.close();
    await first.close();
    rmSync(root, { recursive: true, force: true });
  }
});
