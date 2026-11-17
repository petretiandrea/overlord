import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { run } from "@overlord/core";
import type { DockerCommand } from "@overlord/docker";

/** Production mode requires a separate Docker worker with identical mount paths. */
export async function verifyRuntimeWorker(
  dataDir: string,
  command = run,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<DockerCommand | undefined> {
  if (environment.OVERLORD_RUNTIME_MODE !== "remote") return;
  if (
    !/^tcp:\/\//.test(environment.DOCKER_HOST ?? "") ||
    environment.DOCKER_TLS_VERIFY !== "1" ||
    !environment.DOCKER_CERT_PATH
  )
    throw new Error(
      "Remote runtime requires DOCKER_HOST, DOCKER_TLS_VERIFY=1 and DOCKER_CERT_PATH",
    );

  const certs = environment.DOCKER_CERT_PATH;
  const prefix = [
    "--host",
    environment.DOCKER_HOST!,
    "--tlsverify",
    "--tlscacert",
    join(certs, "ca.pem"),
    "--tlscert",
    join(certs, "cert.pem"),
    "--tlskey",
    join(certs, "key.pem"),
  ];
  const docker: DockerCommand = (args, signal, input, onLine) =>
    command("docker", [...prefix, ...args], { signal, input, onLine });
  for (const path of ["v2-workspaces", "v2-archives"].map((name) => join(dataDir, name))) {
    await mkdir(path, { recursive: true, mode: 0o700 });
    const marker = `.overlord-worker-${randomUUID()}`;
    await writeFile(join(path, marker), "ready", { mode: 0o600 });
    try {
      const result = await docker(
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
        AbortSignal.timeout(120_000),
      );
      if (result.exitCode !== 0)
        throw new Error("Runtime worker cannot access shared Overlord data paths");
    } finally {
      await rm(join(path, marker), { force: true });
    }
  }
  return docker;
}
