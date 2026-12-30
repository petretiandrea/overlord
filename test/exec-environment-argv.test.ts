import assert from "node:assert/strict";
import test from "node:test";
import { run } from "@overlord/core";
import type { EnvironmentInstance } from "@overlord/core/domain";
import { DockerExecutionBackend, type DockerCommand } from "@overlord/docker";
import { SshTransport } from "@overlord/ssh";

const instance: EnvironmentInstance = {
  id: "environment",
  backend: "docker",
  providerResourceId: "container",
  definitionId: "node",
  definitionVersion: 1,
  fingerprint: "spec-v1",
  scope: { kind: "work", key: "work-1", tenantId: "tenant" },
  state: "ready",
  createdAt: new Date().toISOString(),
  expiresAt: new Date(Date.now() + 120000).toISOString(),
};
const inspected = JSON.stringify([
  {
    Id: "container",
    State: { Running: true },
    Config: {
      Labels: {
        "io.overlord.v2.owner": "owner",
        "io.overlord.v2.instance": JSON.stringify(instance),
      },
    },
  },
]);
const environment = {
  CLAUDE_CODE_OAUTH_TOKEN: "oauth-secret",
  OVERLORD_REPOSITORY_TOOLS_TOKEN: "execution-secret",
};

/** A Docker CLI whose `exec` runs the in-container command on the host, so the wrapper is real. */
function fakeDocker(seen: string[][]): DockerCommand {
  return async (args, signal, input) => {
    seen.push(args);
    if (args[0] !== "exec") return { exitCode: 0, output: inspected };
    const [executable, ...rest] = args.slice(args.indexOf("--") + 2);
    return run(executable, rest, { signal, input });
  };
}

async function execute(docker: DockerCommand) {
  const backend = new DockerExecutionBackend("owner", "/unused", docker);
  return backend.exec(
    instance,
    {
      executable: "sh",
      args: ["-c", 'echo "$CLAUDE_CODE_OAUTH_TOKEN $OVERLORD_REPOSITORY_TOOLS_TOKEN"; cat'],
      cwd: "/workspace",
      environment,
      input: "prompt",
    },
    AbortSignal.timeout(10000),
  );
}

test("Docker exec hands the per-execution environment to the command without using argv", async () => {
  const seen: string[][] = [];
  const result = await execute(fakeDocker(seen));
  assert.equal(result.output, "oauth-secret execution-secret\nprompt");
  for (const secret of Object.values(environment))
    assert.ok(!seen.flat().join("\n").includes(secret));
});

test("Docker over SSH keeps the per-execution environment out of the ssh argv", async () => {
  const argv: string[] = [];
  let stdin = "";
  const transport = new SshTransport(
    { destination: "user@host", port: 22, identityFile: "key", knownHostsFile: "known" },
    async (command, args, options) => {
      argv.push(command, ...args);
      const remote = args.at(-1)!;
      if (!remote.includes("'exec'")) return { exitCode: 0, output: inspected };
      stdin = options.input ?? "";
      return { exitCode: 0, output: "" };
    },
  );
  await execute(transport.docker());
  for (const secret of Object.values(environment)) {
    assert.ok(!argv.join("\n").includes(secret));
    assert.ok(stdin.includes(secret));
  }
});
