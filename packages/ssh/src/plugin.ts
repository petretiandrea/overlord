import { createHash } from "node:crypto";
import { z } from "zod";
import type { RemoteBackendContext, RemoteBackendPlugin } from "@overlord/core/application";
import { EnvironmentError } from "@overlord/core/domain";
import { DockerExecutionBackend } from "@overlord/docker";
import { SshTransport } from "./transport.js";
import { SshWorkspaces } from "./workspaces.js";

/** One entry of the `sshBackends` settings. */
export const sshMachineSchema = z.strictObject({
  id: z
    .string()
    .regex(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/)
    .refine((value) => value !== "docker" && value !== "git", "Reserved adapter key"),
  destination: z.string().regex(/^[A-Za-z0-9_.-]+@[A-Za-z0-9_.-]+$/),
  port: z.number().int().min(1).max(65535).default(22),
  identityFileEnv: z.string().regex(/^[A-Z][A-Z0-9_]+$/),
  knownHostsFileEnv: z.string().regex(/^[A-Z][A-Z0-9_]+$/),
  workspaceRoot: z.string().regex(/^\/[A-Za-z0-9_./-]+$/),
  dockerSocket: z
    .string()
    .regex(/^unix:\/\/\/[A-Za-z0-9_./-]+\.sock$/)
    .default("unix:///var/run/docker.sock"),
});
export type SshMachine = z.infer<typeof sshMachineSchema>;

function connection(machine: SshMachine, context: RemoteBackendContext) {
  const identityFile = context.env(machine.identityFileEnv);
  const knownHostsFile = context.env(machine.knownHostsFileEnv);
  if (!identityFile || !knownHostsFile)
    throw new EnvironmentError(
      "policy_denied",
      `Missing SSH key/known_hosts paths for ${machine.id}`,
    );
  return { destination: machine.destination, port: machine.port, identityFile, knownHostsFile };
}

/** Docker on a remote machine reached over SSH, with the workspaces on that machine. */
export const sshBackend: RemoteBackendPlugin<SshMachine> = {
  configSchema: sshMachineSchema,
  check: (machine, context) => void connection(machine, context),
  // Stored as it is to recognise the machine at the next start: do not change the shape.
  endpoint: ({ destination, port, workspaceRoot, dockerSocket }) =>
    JSON.stringify({ destination, port, workspaceRoot, dockerSocket }),
  create(machine, context) {
    const transport = new SshTransport(connection(machine, context));
    const owner = createHash("sha256").update(`${context.owner}:${machine.id}`).digest("hex");
    const workspaces = new SshWorkspaces(transport, machine.workspaceRoot, owner);
    const backend = new DockerExecutionBackend(
      owner,
      workspaces.root,
      transport.docker(machine.dockerSocket),
      {
        backendKey: machine.id,
        allowNetworkEgress: context.allowNetworkEgress,
        mountResolver: (workspace, signal) => workspaces.mountPath(workspace, signal),
      },
    );
    return {
      backend,
      workspaceProvider: machine.id,
      workspaces,
      images: {
        check: (blueprint, tools, signal) => backend.checkImage(blueprint, tools, signal),
        prune: (keep, signal) => backend.pruneImages(keep, signal),
        prepare: (blueprint, signal, options) => backend.prepareImage(blueprint, signal, options),
      },
    };
  },
};
