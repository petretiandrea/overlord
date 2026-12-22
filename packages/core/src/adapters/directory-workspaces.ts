import { createHash } from "node:crypto";
import { chown, lstat, mkdir, readFile, realpath, rename, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { WorkspaceManager } from "../application/execution-ports.js";
import {
  EnvironmentError,
  type Work,
  type WorkspaceDefinition,
  type WorkspaceInstance,
} from "../domain/index.js";

/** Durable file workspace, independent from repository checkouts. */
export class DirectoryWorkspaces implements WorkspaceManager {
  constructor(
    private readonly root: string,
    private readonly archiveRoot: string,
  ) {}
  private async exists(path: string) {
    try {
      await lstat(path);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }
  /** A Task's workspace is separate from the Work's own and from every other Task's. */
  private async paths(workId: string, taskId?: string) {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    await mkdir(this.archiveRoot, { recursive: true, mode: 0o700 });
    const key = createHash("sha256")
      .update(taskId ? `${workId}\u0000task:${taskId}` : workId)
      .digest("hex");
    const directory = join(await realpath(this.root), key);
    const archived = join(await realpath(this.archiveRoot), key);
    for (const path of [directory, archived])
      if (
        (await this.exists(path)) &&
        ((await lstat(path)).isSymbolicLink() || (await realpath(path)) !== path)
      )
        throw new EnvironmentError("policy_denied", "Unsafe workspace directory");
    return { key, directory, archived, location: join(directory, "files") };
  }
  private async verify(work: Work, directory: string, taskId?: string) {
    const manifest = join(directory, "workspace.json");
    if ((await lstat(manifest)).isSymbolicLink())
      throw new EnvironmentError("policy_denied", "Unsafe workspace manifest");
    const metadata = JSON.parse(await readFile(manifest, "utf8"));
    if (
      metadata.workId !== work.id ||
      (metadata.taskId ?? "") !== (taskId ?? "") ||
      JSON.stringify(metadata.definition) !== JSON.stringify(work.route.workspace)
    )
      throw new EnvironmentError("policy_denied", "Workspace owner/definition mismatch");
    const files = join(directory, "files");
    if ((await lstat(files)).isSymbolicLink() || (await realpath(files)) !== files)
      throw new EnvironmentError("policy_denied", "Unsafe workspace files path");
  }
  async materialize(
    work: Work,
    definition: WorkspaceDefinition,
    signal: AbortSignal,
    taskId?: string,
  ): Promise<WorkspaceInstance> {
    signal.throwIfAborted();
    if (definition.provider !== undefined && definition.provider !== "directory")
      throw new EnvironmentError("policy_denied", "Local directory provider required");
    const paths = await this.paths(work.id, taskId);
    const descriptor: WorkspaceInstance = {
      id: paths.key,
      workId: work.id,
      ...(taskId && { taskId }),
      definitionId: definition.id,
      location: paths.location,
      artifactRef: null,
      state: "ready",
    };
    if ((await this.exists(paths.directory)) || (await this.exists(paths.archived)))
      return this.restore(work, descriptor, signal);
    await mkdir(paths.directory, { mode: 0o700 });
    await mkdir(paths.location, { mode: 0o700 });
    if (process.getuid?.() === 0) {
      const owner = work.route.environment.configuration.user ?? "1000:1000";
      if (!/^[1-9]\d*:\d+$/.test(owner))
        throw new EnvironmentError("policy_denied", "Non-root workspace UID:GID required");
      const [uid, gid] = owner.split(":").map(Number);
      await chown(paths.location, uid, gid);
    }
    await writeFile(
      join(paths.directory, "workspace.json"),
      JSON.stringify({ workId: work.id, ...(taskId && { taskId }), definition }),
      { flag: "wx", mode: 0o600 },
    );
    return descriptor;
  }
  async restore(
    work: Work,
    workspace: WorkspaceInstance,
    signal: AbortSignal,
  ): Promise<WorkspaceInstance> {
    signal.throwIfAborted();
    const paths = await this.paths(work.id, workspace.taskId);
    if (
      workspace.id !== paths.key ||
      workspace.workId !== work.id ||
      workspace.definitionId !== work.route.workspace.id ||
      resolve(workspace.location) !== paths.location ||
      (workspace.artifactRef && workspace.artifactRef !== paths.archived)
    )
      throw new EnvironmentError("policy_denied", "Workspace ownership/location mismatch");
    const active = await this.exists(paths.directory);
    const archived = await this.exists(paths.archived);
    if (active && archived)
      throw new EnvironmentError("conflict", "Both active and archived workspace exist");
    if (archived) {
      await this.verify(work, paths.archived, workspace.taskId);
      await rename(paths.archived, paths.directory);
    }
    await this.verify(work, paths.directory, workspace.taskId);
    return { ...workspace, artifactRef: null, state: "ready" };
  }
  async archive(
    work: Work,
    workspace: WorkspaceInstance,
    signal: AbortSignal,
  ): Promise<WorkspaceInstance> {
    signal.throwIfAborted();
    const paths = await this.paths(work.id, workspace.taskId);
    if (
      workspace.id !== paths.key ||
      workspace.workId !== work.id ||
      resolve(workspace.location) !== paths.location
    )
      throw new EnvironmentError("policy_denied", "Workspace ownership/location mismatch");
    const active = await this.exists(paths.directory);
    const archived = await this.exists(paths.archived);
    if (active && archived)
      throw new EnvironmentError("conflict", "Both active and archived workspace exist");
    await this.verify(work, active ? paths.directory : paths.archived, workspace.taskId);
    if (active) await rename(paths.directory, paths.archived);
    return { ...workspace, state: "archived", artifactRef: paths.archived };
  }
  async finalize(work: Work, signal: AbortSignal) {
    signal.throwIfAborted();
    const paths = await this.paths(work.id);
    await this.verify(work, (await this.exists(paths.archived)) ? paths.archived : paths.directory);
  }
}
