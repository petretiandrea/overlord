import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { run } from "@overlord/core";
import type { ReadinessCheck } from "@overlord/core/domain";
import type { DockerCommand } from "@overlord/docker";

/**
 * Production mode requires a separate Docker worker with identical mount paths.
 * Building the transport is fatal when misconfigured; proving the shared paths is `probeSharedPaths`.
 */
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
  return docker;
}

/** Backend preflight: the worker must see the Overlord data paths at the same location. */
export async function probeSharedPaths(
  dataDir: string,
  docker: DockerCommand,
  signal: AbortSignal,
): Promise<ReadinessCheck[]> {
  const id = "shared-paths";
  const label = "Paths shared with the Docker worker";
  try {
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
          AbortSignal.any([signal, AbortSignal.timeout(120_000)]),
        );
        if (result.exitCode !== 0)
          return [
            {
              id,
              label,
              status: "problem",
              detail: "The Docker worker cannot read Overlord's data paths.",
              fix: "Mount the same Overlord data paths, at the same location, on the worker.",
            },
          ];
      } finally {
        await rm(join(path, marker), { force: true });
      }
    }
  } catch (error) {
    return [
      {
        id,
        label,
        status: "problem",
        detail: `Check failed: ${error instanceof Error ? error.message : String(error)}`,
        fix: "Check that the Docker worker is reachable and that the data paths exist.",
      },
    ];
  }
  return [{ id, label, status: "ok", detail: "The Docker worker can see Overlord's data paths." }];
}
