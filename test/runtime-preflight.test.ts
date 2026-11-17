import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { verifyRuntimeWorker } from "../src/runtime-preflight.js";

test("remote worker refuses unauthenticated Docker endpoint before provisioning", async () => {
  const directory = mkdtempSync(join(tmpdir(), "overlord-worker-preflight-"));
  const previous = {
    mode: process.env.OVERLORD_RUNTIME_MODE,
    host: process.env.DOCKER_HOST,
    verify: process.env.DOCKER_TLS_VERIFY,
    cert: process.env.DOCKER_CERT_PATH,
  };
  try {
    process.env.OVERLORD_RUNTIME_MODE = "remote";
    process.env.DOCKER_HOST = "tcp://worker.example:2375";
    delete process.env.DOCKER_TLS_VERIFY;
    delete process.env.DOCKER_CERT_PATH;
    await assert.rejects(() => verifyRuntimeWorker(directory), /DOCKER_TLS_VERIFY=1/);
  } finally {
    for (const [name, value] of [
      ["OVERLORD_RUNTIME_MODE", previous.mode],
      ["DOCKER_HOST", previous.host],
      ["DOCKER_TLS_VERIFY", previous.verify],
      ["DOCKER_CERT_PATH", previous.cert],
    ] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(directory, { recursive: true, force: true });
  }
});

test("verified worker pins TLS endpoint and probes legacy plus v2 shared paths before exposing transport", async () => {
  const directory = mkdtempSync(join(tmpdir(), "overlord-worker-verified-"));
  const calls: { args: string[]; input?: string }[] = [];
  const environment = {
    OVERLORD_RUNTIME_MODE: "remote",
    DOCKER_HOST: "tcp://docker:2376",
    DOCKER_TLS_VERIFY: "1",
    DOCKER_CERT_PATH: "/certs/client",
  };
  try {
    const transport = await verifyRuntimeWorker(
      directory,
      async (_command, args, options) => {
        calls.push({ args, input: options?.input });
        return { exitCode: 0, output: "" };
      },
      environment,
    );
    assert.ok(transport);
    assert.equal(calls.length, 2);
    for (const name of ["v2-workspaces", "v2-archives"]) {
      assert.ok(
        calls.some((call) =>
          call.args.includes(`type=bind,source=${join(directory, name)},target=/probe,readonly`),
        ),
      );
      assert.deepEqual(readdirSync(join(directory, name)), []);
    }
    await transport(["info"], AbortSignal.timeout(1000), "stdin");
    assert.equal(calls[2].args[0], "--host");
    assert.equal(calls[2].args[1], "tcp://docker:2376");
    assert.ok(calls[2].args.includes("--tlsverify"));
    assert.equal(calls[2].input, "stdin");
    await assert.rejects(
      verifyRuntimeWorker(
        directory,
        async () => ({ exitCode: 1, output: "sensitive daemon diagnostics" }),
        environment,
      ),
      /cannot access shared/,
    );
    assert.deepEqual(readdirSync(join(directory, "v2-workspaces")), []);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
