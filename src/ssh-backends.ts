import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type {
  EnvironmentRepository,
  ExecutionBackend,
  ExecutionRepository,
  WorkRepository,
  WorkspaceManager,
} from "@overlord/core/application";
import { EnvironmentError } from "@overlord/core/domain";
import { DockerExecutionBackend } from "@overlord/docker";
import { SshTransport, SshWorkspaces } from "@overlord/ssh";
import { backendEntry, providerOf, type BackendCatalog } from "./backend-catalog.js";
import type { OrchestrationSettings } from "./orchestration-config.js";

type SshBackendSettings = OrchestrationSettings["sshBackends"][number];

export interface SshBackendHost {
  dataDir: string;
  /** Identifies this controller on the remote machine. */
  owner: string;
  allowNetworkEgress: () => boolean;
  env: (name: string) => string | undefined;
  /** The live registries: the environment service and the workspace registry read these same maps. */
  backends: Map<string, ExecutionBackend>;
  workspaces: Map<string, WorkspaceManager>;
  catalog: BackendCatalog;
  stores: {
    works: Pick<WorkRepository, "getWork">;
    executions: Pick<ExecutionRepository, "listExecutionsByStatus">;
    environments: Pick<EnvironmentRepository, "listEnvironments" | "listWorkspaceInstances">;
  };
}

/** The remote machines of `sshBackends`, registered and removed while the controller runs (ADR 0023). */
export class SshBackends {
  private readonly registered = new Map<string, SshBackendSettings>();
  constructor(private readonly host: SshBackendHost) {}

  /** Throws, before anything is saved or changed, when `next` cannot be applied now. */
  check(next: readonly SshBackendSettings[]): void {
    const kept = new Set(next.map((remote) => remote.id));
    for (const id of this.registered.keys()) if (!kept.has(id)) this.assertUnused(id);
    for (const remote of next) {
      const current = this.registered.get(remote.id);
      if (isDeepStrictEqual(current, remote)) continue;
      if (!current && (this.host.backends.has(remote.id) || this.host.workspaces.has(remote.id)))
        throw new EnvironmentError("conflict", `Backend key ${remote.id} is already in use`);
      this.connection(remote);
      this.assertSameEndpoint(remote);
    }
  }

  /** Brings the registries in line with `next`; returns the keys registered by this call. */
  apply(next: readonly SshBackendSettings[]): string[] {
    this.check(next);
    const kept = new Set(next.map((remote) => remote.id));
    for (const id of [...this.registered.keys()])
      if (!kept.has(id)) {
        this.registered.delete(id);
        this.host.backends.delete(id);
        this.host.workspaces.delete(id);
        this.host.catalog.unregister(id);
      }
    const added: string[] = [];
    for (const remote of next) {
      if (isDeepStrictEqual(this.registered.get(remote.id), remote)) continue;
      this.register(remote);
      added.push(remote.id);
    }
    return added;
  }

  private register(remote: SshBackendSettings): void {
    const transport = new SshTransport(this.connection(remote));
    const owner = createHash("sha256").update(`${this.host.owner}:${remote.id}`).digest("hex");
    const workspaces = new SshWorkspaces(transport, remote.workspaceRoot, owner);
    const backend = new DockerExecutionBackend(
      owner,
      workspaces.root,
      transport.docker(remote.dockerSocket),
      {
        backendKey: remote.id,
        allowNetworkEgress: this.host.allowNetworkEgress,
        mountResolver: (workspace, signal) => workspaces.mountPath(workspace, signal),
      },
    );
    this.pinEndpoint(remote);
    this.host.workspaces.set(remote.id, workspaces);
    this.host.backends.set(remote.id, backend);
    this.host.catalog.register(
      backendEntry(remote.id, backend, {
        workspaceProvider: remote.id,
        images: {
          check: (blueprint, tools, signal) => backend.checkImage(blueprint, tools, signal),
          prepare: (blueprint, signal, options) => backend.prepareImage(blueprint, signal, options),
        },
      }),
    );
    this.registered.set(remote.id, structuredClone(remote));
  }

  private connection(remote: SshBackendSettings) {
    const identityFile = this.host.env(remote.identityFileEnv);
    const knownHostsFile = this.host.env(remote.knownHostsFileEnv);
    if (!identityFile || !knownHostsFile)
      throw new EnvironmentError(
        "policy_denied",
        `Missing SSH key/known_hosts paths for ${remote.id}`,
      );
    return { destination: remote.destination, port: remote.port, identityFile, knownHostsFile };
  }

  // Persist endpoint identity: an alias must never redirect durable Work to another host.
  private endpoint(remote: SshBackendSettings) {
    return {
      path: join(this.host.dataDir, `ssh-${remote.id}.json`),
      identity: JSON.stringify({
        destination: remote.destination,
        port: remote.port,
        workspaceRoot: remote.workspaceRoot,
        dockerSocket: remote.dockerSocket,
      }),
    };
  }

  private assertSameEndpoint(remote: SshBackendSettings): void {
    const { path, identity } = this.endpoint(remote);
    let pinned: string;
    try {
      pinned = readFileSync(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    if (pinned !== identity)
      throw new EnvironmentError(
        "conflict",
        `SSH backend ${remote.id} endpoint changed; configure a new alias`,
      );
  }

  private pinEndpoint(remote: SshBackendSettings): void {
    const { path, identity } = this.endpoint(remote);
    try {
      writeFileSync(path, identity, { flag: "wx", mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }

  /** A machine that still runs something or holds files must stay reachable. */
  private assertUnused(id: string): void {
    const { works, executions, environments } = this.host.stores;
    const running = executions
      .listExecutionsByStatus(["queued", "provisioning", "running"])
      .filter((entry) => works.getWork(entry.workId)?.route.environment.backend === id).length;
    const live = environments
      .listEnvironments()
      .filter(({ instance }) => instance.backend === id && instance.state !== "terminated").length;
    const folders = environments.listWorkspaceInstances().filter((workspace) => {
      const work = works.getWork(workspace.workId);
      return work && providerOf(work.route.workspace) === id;
    }).length;
    if (running || live || folders)
      throw new EnvironmentError(
        "conflict",
        `SSH backend ${id} is in use (${running} executions, ${live} environments, ${folders} workspaces); ` +
          "finish or terminate them and let retention delete the workspaces before removing it",
      );
  }
}
