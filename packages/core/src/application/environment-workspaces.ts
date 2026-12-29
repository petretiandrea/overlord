import { isClosedWork } from "../domain/works.js";
import { EnvironmentError, type WorkspaceRetentionPolicy } from "../domain/environment-policy.js";
import type { WorkspaceInstance } from "../domain/execution.js";
import type { WorkspaceManager } from "./execution-ports.js";

import type { EnvironmentStores } from "./environment-ports.js";
import type { PageRequest } from "./persistence.js";

import { EnvironmentLocks } from "./environment-locks.js";

/** The durable workspaces of Works: inventory, changes, archive and release. */
export class WorkspaceCustody {
  private readonly stores: EnvironmentStores;
  private readonly workspaces: WorkspaceManager;
  private readonly clock: () => number;
  private readonly retention: WorkspaceRetentionPolicy;
  private readonly locks: EnvironmentLocks;
  constructor(options: {
    stores: EnvironmentStores;
    workspaces: WorkspaceManager;
    clock: () => number;
    retention: WorkspaceRetentionPolicy;
    locks: EnvironmentLocks;
  }) {
    this.stores = options.stores;
    this.workspaces = options.workspaces;
    this.clock = options.clock;
    this.retention = options.retention;
    this.locks = options.locks;
  }

  workspaceInventory() {
    // Only existing workspaces: a released one is forgotten, and a Work without one has nothing to report.
    return this.stores.environments
      .listWorkspaceInstances()
      .flatMap((item) => this.inventory(item));
  }

  pageWorkspaceInventory(page: PageRequest) {
    const { items, next } = this.stores.environments.pageWorkspaceInstances(page);
    return { items: items.flatMap((item) => this.inventory(item)), next };
  }

  private inventory(workspace: WorkspaceInstance) {
    const work = this.stores.works.getWork(workspace.workId);
    if (!work) return [];
    return [
      {
        workId: work.id,
        workStatus: work.status,
        workspace,
        retention: this.retention.decide(
          work,
          workspace,
          this.stores.environments
            .listEnvironments(work.id)
            .some((record) => record.instance.state !== "terminated"),
          this.clock(),
        ),
      },
    ];
  }

  updateWorkspace(
    workId: string,
    signal: AbortSignal,
    change: (workspace: WorkspaceInstance, signal: AbortSignal, save: () => void) => Promise<void>,
  ) {
    return this.locks.locked(workId, signal, async (lease, operationSignal) => {
      const workspace = this.stores.environments.getWorkspaceInstance(workId);
      if (!workspace || workspace.state === "archived")
        throw new EnvironmentError("conflict", "Workspace not ready");
      const identity = JSON.stringify([
        workspace.id,
        workspace.workId,
        workspace.definitionId,
        workspace.location,
        workspace.artifactRef,
        workspace.state,
      ]);
      const save = () => {
        if (
          JSON.stringify([
            workspace.id,
            workspace.workId,
            workspace.definitionId,
            workspace.location,
            workspace.artifactRef,
            workspace.state,
          ]) !== identity
        )
          throw new EnvironmentError("policy_denied", "Workspace identity cannot change");
        this.stores.environments.updateWorkspaceInstance(workspace, lease, this.clock());
      };
      await change(workspace, operationSignal, save);
      save();
      return workspace;
    });
  }

  archiveWorkspace(
    workId: string,
    signal: AbortSignal,
    manual = false,
  ): Promise<WorkspaceInstance> {
    return this.locks.locked(workId, signal, async (lease, operationSignal) => {
      const work = this.stores.works.getWork(workId);
      const workspace = this.stores.environments.getWorkspaceInstance(workId);
      if (!work || !workspace) throw new EnvironmentError("not_found", "Workspace not found");
      const live = this.stores.environments
        .listEnvironments(workId)
        .some((record) => record.instance.state !== "terminated");
      if (!isClosedWork(work) || live)
        throw new EnvironmentError(
          "conflict",
          "Close Work and terminate compute before archiving workspace",
        );
      const decision = this.retention.decide(work, workspace, live, this.clock());
      if (workspace.artifactRef) return workspace;
      if (!manual && !decision.archive)
        throw new EnvironmentError("policy_denied", decision.reason);
      if (!this.workspaces.archive)
        throw new EnvironmentError(
          "unsupported_capability",
          "Workspace provider does not support durable archive",
        );
      const archived = await this.workspaces.archive(work, workspace, operationSignal);
      if (
        archived.id !== workspace.id ||
        archived.workId !== workspace.workId ||
        archived.location !== workspace.location ||
        !archived.artifactRef
      )
        throw new EnvironmentError("infrastructure", "Workspace archive identity mismatch");
      this.stores.environments.updateWorkspaceInstance(archived, lease, this.clock());
      this.stores.environments.auditEnvironment(
        workId,
        null,
        "workspace.archive",
        manual ? "Explicit workspace archive" : decision.reason,
        new Date(this.clock()).toISOString(),
      );
      return archived;
    });
  }

  /** Frees the storage of an archived workspace and forgets it; a reopened Work gets a new one. */
  releaseWorkspace(workId: string, signal: AbortSignal, manual = false): Promise<void> {
    return this.locks.locked(workId, signal, async (lease, operationSignal) => {
      const work = this.stores.works.getWork(workId);
      const workspace = this.stores.environments.getWorkspaceInstance(workId);
      if (!work || !workspace) throw new EnvironmentError("not_found", "Workspace not found");
      const live = this.stores.environments
        .listEnvironments(workId)
        .some((record) => record.instance.state !== "terminated");
      if (!isClosedWork(work) || live)
        throw new EnvironmentError(
          "conflict",
          "Close Work and terminate compute before releasing workspace",
        );
      if (!workspace.artifactRef && workspace.state !== "archived")
        throw new EnvironmentError("conflict", "Archive the workspace before releasing it");
      const decision = this.retention.release(work, workspace, live, this.clock());
      if (!manual && !decision.release)
        throw new EnvironmentError("policy_denied", decision.reason);
      if (!this.workspaces.release)
        throw new EnvironmentError(
          "unsupported_capability",
          "Workspace provider cannot release storage",
        );
      await this.workspaces.release(work, workspace, operationSignal);
      this.stores.environments.deleteWorkspaceInstance(workspace, lease, this.clock());
      this.stores.environments.auditEnvironment(
        workId,
        null,
        "workspace.release",
        manual ? "Explicit workspace release" : decision.reason,
        new Date(this.clock()).toISOString(),
      );
    });
  }

  /**
   * Frees the folder of a closed Work now, without waiting for the retention time: archives it when it is not yet,
   * then releases the storage. A reopened Work gets a new, empty folder.
   */
  async freeWorkspace(workId: string, signal: AbortSignal): Promise<void> {
    const workspace = this.stores.environments.getWorkspaceInstance(workId);
    if (!workspace) throw new EnvironmentError("not_found", "Workspace not found");
    if (!workspace.artifactRef && workspace.state !== "archived")
      await this.archiveWorkspace(workId, signal, true);
    await this.releaseWorkspace(workId, signal, true);
  }

  async retainClosedWorkspaces(
    signal: AbortSignal,
  ): Promise<{ archived: string[]; released: string[]; errors: string[] }> {
    const result = {
      archived: [] as string[],
      released: [] as string[],
      errors: [] as string[],
    };
    for (const item of this.workspaceInventory())
      if (item.retention.archive) {
        try {
          await this.archiveWorkspace(item.workId, signal);
          result.archived.push(item.workId);
        } catch {
          result.errors.push(item.workId);
        }
      }
    if (this.workspaces.release)
      for (const item of this.workspaceInventory()) {
        const work = this.stores.works.getWork(item.workId);
        if (!work) continue;
        const live = this.stores.environments
          .listEnvironments(item.workId)
          .some((record) => record.instance.state !== "terminated");
        if (!this.retention.release(work, item.workspace, live, this.clock()).release) continue;
        try {
          await this.releaseWorkspace(item.workId, signal);
          result.released.push(item.workId);
        } catch {
          result.errors.push(item.workId);
        }
      }
    return result;
  }
}
