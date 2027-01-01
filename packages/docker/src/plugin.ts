import { run } from "@overlord/core";
import type { BackendPlugin } from "@overlord/core/application";
import { prepareBundledImage } from "./bundled-image.js";
import { DockerExecutionBackend, type DockerCommand } from "./execution-backend.js";
import {
  parseWorker,
  probeSharedPaths,
  workerCommand,
  workerEnvironment,
  type RemoteWorker,
} from "./worker.js";

/** Docker on the controller's machine, or on its separate worker (Compose/DinD). */
export const dockerBackend: BackendPlugin<{ remote?: RemoteWorker }> = {
  id: "docker",
  label: "Use Docker on this machine (switch off when the controller has no Docker)",
  configSchema: { parse: parseWorker },
  configFromEnv: workerEnvironment,
  create({ remote }, context) {
    const worker = remote && workerCommand(remote);
    // The bundled base image is built by the controller's own Docker, or by its worker.
    const command: DockerCommand = worker ?? ((args, signal) => run("docker", args, { signal }));
    const backend = new DockerExecutionBackend(context.owner, context.workspaceRoot, worker, {
      allowNetworkEgress: context.allowNetworkEgress,
      sharedPathProbe: worker
        ? (signal) => probeSharedPaths(context.dataDir, worker, signal)
        : undefined,
      // Execution may be enabled after startup, so the startup prebuild cannot be relied on.
      prepareBase: (blueprint) => prepareBundledImage(blueprint, context.bundledImage, command),
    });
    return {
      backend,
      workspaceProvider: "directory",
      images: {
        check: (blueprint, tools, signal) => backend.checkImage(blueprint, tools, signal),
        prune: (keep, signal) => backend.pruneImages(keep, signal),
        prepare: async (blueprint, signal, options) => {
          await prepareBundledImage(blueprint, context.bundledImage, command);
          await backend.prepareImage(blueprint, signal, options);
        },
      },
    };
  },
};
