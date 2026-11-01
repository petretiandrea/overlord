import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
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
