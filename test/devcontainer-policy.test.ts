import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { validateDevContainerPolicy } from "@overlord/docker";

test("Dev Container policy accepts project setup and blocks host escape options", async () => {
  const directory = mkdtempSync(join(tmpdir(), "overlord-devcontainer-policy-"));
  const path = join(directory, "devcontainer.json");
  try {
    writeFileSync(
      path,
      '{ // project setup\n "build": {"dockerfile":"Dockerfile"}, "postCreateCommand":"npm ci", }',
    );
    await validateDevContainerPolicy(path);
    for (const config of [
      { image: "node:24", mounts: ["source=/,target=/host,type=bind"] },
      { image: "node:24", initializeCommand: "id" },
      { dockerComposeFile: "compose.yml" },
      { image: "node:24", runArgs: ["--privileged"] },
      { image: "node:24", features: { "ghcr.io/example/feature": {} } },
    ]) {
      writeFileSync(path, JSON.stringify(config));
      await assert.rejects(
        () => validateDevContainerPolicy(path),
        /requires operator-reviewed runtime policy/,
      );
    }
    writeFileSync(path, JSON.stringify({ image: "node:24", remoteUser: "root" }));
    await assert.rejects(
      () => validateDevContainerPolicy(path),
      /remoteUser is not supported by Docker runtime/,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
