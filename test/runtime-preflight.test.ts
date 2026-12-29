import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  DockerExecutionBackend,
  parseWorker,
  probeSharedPaths,
  workerCommand,
  workerEnvironment,
} from "@overlord/docker";

test("remote worker refuses unauthenticated Docker endpoint before provisioning", () => {
  const environment: Record<string, string> = {
    OVERLORD_RUNTIME_MODE: "remote",
    DOCKER_HOST: "tcp://worker.example:2375",
  };
  assert.throws(
    () => parseWorker(workerEnvironment((name) => environment[name])),
    /DOCKER_TLS_VERIFY=1/,
  );
});

const remote: Record<string, string> = {
  OVERLORD_RUNTIME_MODE: "remote",
  DOCKER_HOST: "tcp://docker:2376",
  DOCKER_TLS_VERIFY: "1",
  DOCKER_CERT_PATH: "/certs/client",
};

test("verified worker pins the TLS endpoint without touching the shared paths", async () => {
  const calls: { args: string[]; input?: string }[] = [];
  const { remote: worker } = parseWorker(workerEnvironment((name) => remote[name]));
  assert.ok(worker);
  const transport = workerCommand(worker, async (_command, args, options) => {
    calls.push({ args, input: options?.input });
    return { exitCode: 0, output: "" };
  });
  assert.equal(calls.length, 0);
  await transport(["info"], AbortSignal.timeout(1000), "stdin");
  assert.equal(calls[0].args[0], "--host");
  assert.equal(calls[0].args[1], "tcp://docker:2376");
  assert.ok(calls[0].args.includes("--tlsverify"));
  assert.equal(calls[0].input, "stdin");
});

test("shared path probe reports ok after probing legacy plus v2 paths and cleaning up", async () => {
  const directory = mkdtempSync(join(tmpdir(), "overlord-worker-probe-"));
  const calls: string[][] = [];
  try {
    const checks = await probeSharedPaths(
      directory,
      async (args) => {
        calls.push(args);
        return { exitCode: 0, output: "" };
      },
      AbortSignal.timeout(5000),
    );
    assert.equal(calls.length, 2);
    for (const name of ["v2-workspaces", "v2-archives"]) {
      assert.ok(
        calls.some((args) =>
          args.includes(`type=bind,source=${join(directory, name)},target=/probe,readonly`),
        ),
      );
      assert.deepEqual(readdirSync(join(directory, name)), []);
    }
    assert.deepEqual(
      checks.map((check) => check.status),
      ["ok"],
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("shared path probe reports a problem, not an exception, and hides daemon output", async () => {
  const directory = mkdtempSync(join(tmpdir(), "overlord-worker-probe-"));
  try {
    const checks = await probeSharedPaths(
      directory,
      async () => ({ exitCode: 1, output: "sensitive daemon diagnostics" }),
      AbortSignal.timeout(5000),
    );
    assert.equal(checks.length, 1);
    assert.equal(checks[0]!.status, "problem");
    assert.match(checks[0]!.detail, /cannot access shared|cannot read/i);
    assert.ok(!JSON.stringify(checks).includes("sensitive"));
    assert.ok(checks[0]!.fix);
    assert.deepEqual(readdirSync(join(directory, "v2-workspaces")), []);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a Docker backend runs the injected shared path probe as its preflight", async () => {
  const check = {
    id: "shared-paths",
    label: "Shared paths",
    status: "ok" as const,
    detail: "ok",
  };
  const backend = new DockerExecutionBackend("owner", "/root", undefined, {
    sharedPathProbe: async () => [check],
  });
  assert.deepEqual(await backend.preflight!(AbortSignal.timeout(1000)), [check]);
  assert.equal(new DockerExecutionBackend("owner", "/root").preflight, undefined);
});
