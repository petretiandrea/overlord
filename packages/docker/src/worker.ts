import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { run } from "@overlord/core";
import type { ReadinessCheck } from "@overlord/core/domain";
import type { DockerCommand } from "./execution-backend.js";

/** The separate Docker worker of production mode, with identical mount paths. */
export interface RemoteWorker {
  host: string;
  certPath: string;
}

/** Where the worker is configured: the controller's environment. */
export const workerEnvironment = (env: (name: string) => string | undefined) => ({
  mode: env("OVERLORD_RUNTIME_MODE"),
  host: env("DOCKER_HOST"),
  tlsVerify: env("DOCKER_TLS_VERIFY"),
  certPath: env("DOCKER_CERT_PATH"),
});

/** A misconfigured worker is fatal; proving the shared paths is `probeSharedPaths`. */
export function parseWorker(raw: unknown): { remote?: RemoteWorker } {
  const { mode, host, tlsVerify, certPath } = raw as ReturnType<typeof workerEnvironment>;
  if (mode !== "remote") return {};
  if (!/^tcp:\/\//.test(host ?? "") || tlsVerify !== "1" || !certPath)
    throw new Error(
      "Remote runtime requires DOCKER_HOST, DOCKER_TLS_VERIFY=1 and DOCKER_CERT_PATH",
    );
  return { remote: { host: host!, certPath } };
}

/** The Docker CLI pinned to the worker's TLS endpoint. */
export function workerCommand({ host, certPath }: RemoteWorker, command = run): DockerCommand {
  const prefix = [
    "--host",
    host,
    "--tlsverify",
    "--tlscacert",
    join(certPath, "ca.pem"),
    "--tlscert",
    join(certPath, "cert.pem"),
    "--tlskey",
    join(certPath, "key.pem"),
  ];
  return (args, signal, input, onLine) =>
    command("docker", [...prefix, ...args], { signal, input, onLine });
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
