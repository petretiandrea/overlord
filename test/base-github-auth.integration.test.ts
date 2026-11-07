import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DockerBaseRuntime } from "@overlord/docker";

test(
  "base runtime gives Git and gh repository-scoped GitHub App credentials",
  {
    skip: process.env.RUN_DOCKER_INTEGRATION !== "1",
  },
  async () => {
    const data = mkdtempSync(join(tmpdir(), "overlord-base-github-"));
    const workspace = join(data, "workspaces", "test", "repo");
    const output = join(data, "workspaces", "test", ".conversation-output", "turn-1");
    const home = join(data, "agent-home");
    for (const path of [workspace, output, home]) mkdirSync(path, { recursive: true });
    const repositories = ["root", "client", "template"].map((name) => ({
      fullName: `acme/${name}`,
      cloneUrl: `https://github.com/acme/${name}.git`,
    }));
    const runtime = new DockerBaseRuntime(
      data,
      { image: "overlord-conversation:codex-0.164.0-gh1" },
      {
        async listRepositories() {
          return repositories;
        },
        async environment() {
          return undefined;
        },
        async lease(repository) {
          const name = repository.match(/\/(root|client|template)\.git$/)?.[1];
          return name
            ? {
                token: `test-token-${name}`,
                expiresAt: Date.now() + 60_000,
                gitIdentity: { name: "test[bot]", email: "1+test[bot]@users.noreply.github.com" },
              }
            : null;
        },
      },
    );
    try {
      for (const repository of repositories) {
        const path =
          repository.fullName === "acme/root"
            ? workspace
            : join(workspace, "repositories", ...repository.fullName.split("/"));
        mkdirSync(path, { recursive: true });
        execFileSync("git", ["init", path]);
        execFileSync("git", ["-C", path, "remote", "add", "origin", repository.cloneUrl]);
      }
      const script = repositories
        .map((repository) =>
          [
            `cd ${repository.fullName === "acme/root" ? "/workspace" : `/workspace/repositories/${repository.fullName}`}`,
            `printf 'protocol=https\\nhost=github.com\\npath=${repository.fullName}.git\\n\\n' | git credential fill | grep -Fx 'password=test-token-${repository.fullName.split("/")[1]}'`,
            `test "$(gh auth token)" = 'test-token-${repository.fullName.split("/")[1]}'`,
            "git -c commit.gpgsign=false commit --allow-empty -m 'bot identity' >/dev/null",
            "test \"$(git log -1 --format='%an|%ae|%cn|%ce')\" = 'test[bot]|1+test[bot]@users.noreply.github.com|test[bot]|1+test[bot]@users.noreply.github.com'",
          ].join(" && "),
        )
        .join(" && ");
      const result = await runtime.runReadOnly(
        workspace,
        output,
        home,
        ["sh", "-c", script],
        "",
        () => {},
        {
          workspaceWritable: true,
          tools: [{ envVar: "OVERLORD_LINEAR_TOOL_TOKEN", token: "first-token" }],
        },
      );
      assert.equal(result.exitCode, 0, result.output);
      const container = execFileSync(
        "docker",
        [
          "ps",
          "-q",
          "--filter",
          "label=overlord.profile=base",
          "--filter",
          "label=overlord.workspace=test",
        ],
        { encoding: "utf8" },
      ).trim();
      assert.ok(container);
      const nextOutput = join(data, "workspaces", "test", ".conversation-output", "turn-2");
      mkdirSync(nextOutput);
      const next = await runtime.runReadOnly(
        workspace,
        nextOutput,
        home,
        ["sh", "-c", 'test "$OVERLORD_LINEAR_TOOL_TOKEN" = second-token && test -d /output/turn-2'],
        "",
        () => {},
        {
          workspaceWritable: true,
          tools: [{ envVar: "OVERLORD_LINEAR_TOOL_TOKEN", token: "second-token" }],
        },
      );
      assert.equal(next.exitCode, 0, next.output);
      assert.equal(
        execFileSync("docker", ["ps", "-q", "--filter", "label=overlord.workspace=test"], {
          encoding: "utf8",
        }).trim(),
        container,
      );
      await runtime.suspendIdle(0);
      assert.equal(
        execFileSync("docker", ["inspect", "--format", "{{.State.Running}}", container], {
          encoding: "utf8",
        }).trim(),
        "false",
      );
      const recoveredRuntime = new DockerBaseRuntime(data, {
        image: "overlord-conversation:codex-0.164.0-gh1",
      });
      await recoveredRuntime.recover();
      const resumed = await recoveredRuntime.runReadOnly(
        workspace,
        nextOutput,
        home,
        ["sh", "-c", "test -d /workspace/repositories/acme/client"],
        "",
        () => {},
        { workspaceWritable: true },
      );
      assert.equal(resumed.exitCode, 0, resumed.output);
      assert.equal(
        execFileSync("docker", ["ps", "-q", "--filter", "label=overlord.workspace=test"], {
          encoding: "utf8",
        }).trim(),
        container,
      );
    } finally {
      await runtime.stop(workspace);
      rmSync(data, { recursive: true, force: true });
    }
  },
);
