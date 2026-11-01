import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { checked } from "@overlord/core";

/** Production mode requires a separate Docker worker with identical mount paths. */
export async function verifyRuntimeWorker(dataDir: string): Promise<void> {
  if (process.env.OVERLORD_RUNTIME_MODE !== "remote") return;
  if (
    !/^tcp:\/\//.test(process.env.DOCKER_HOST ?? "") ||
    process.env.DOCKER_TLS_VERIFY !== "1" ||
    !process.env.DOCKER_CERT_PATH
  )
    throw new Error(
      "Remote runtime requires DOCKER_HOST, DOCKER_TLS_VERIFY=1 and DOCKER_CERT_PATH",
    );

  for (const path of [join(dataDir, "workspaces"), join(dataDir, "codex-home")]) {
    await mkdir(path, { recursive: true, mode: 0o700 });
    const marker = `.overlord-worker-${randomUUID()}`;
    await writeFile(join(path, marker), "ready", { mode: 0o600 });
    try {
      await checked(
        "docker",
        [
          "run",
          "--rm",
          "--network=none",
          "--mount",
          `type=bind,source=${path},target=/probe,readonly`,
          "node:24-bookworm-slim",
          "node",
          "-e",
          `process.exit(require('fs').readFileSync('/probe/${marker}','utf8')==='ready'?0:1)`,
        ],
        { signal: AbortSignal.timeout(120_000) },
      );
    } finally {
      await rm(join(path, marker), { force: true });
    }
  }
}
