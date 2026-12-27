import { createHash } from "node:crypto";
import type { WorkspaceManager } from "@overlord/core/application";
import {
  CapacityUnavailable,
  EnvironmentError,
  type Work,
  type WorkspaceDefinition,
  type WorkspaceInstance,
} from "@overlord/core/domain";
import { KubeError, type KubeApi, type PvcManifest } from "./api.js";
import { ownerHash, ownerLabel } from "./manifest.js";

export const archivedLabel = "overlord.io/archived";
export const workAnnotation = "overlord.io/work";
export const definitionAnnotation = "overlord.io/workspace-definition";

export interface KubernetesWorkspacesOptions {
  /** Requested size of every workspace PVC (ADR 0012, punto 7). */
  size: string;
  /** `ReadWriteOncePod` where the cluster supports it; one Pod at a time either way. */
  accessMode: "ReadWriteOnce" | "ReadWriteOncePod";
  /** The cluster default when omitted. */
  storageClass?: string;
}

const workKey = (workId: string) => createHash("sha256").update(workId).digest("hex");
export const claimName = (workId: string) => `overlord-ws-${workKey(workId).slice(0, 20)}`;

/**
 * Workspace of a Work on a PVC mounted at /workspace by the Pod, never by the controller.
 * The claim is only created, found and labelled here: ownership of the files is `fsGroup`'s job
 * and archiving marks the claim without exporting or deleting it; releasing deletes an archived claim (ADR 0012
 * punto 7, ADR 0024).
 */
export class KubernetesWorkspaces implements WorkspaceManager {
  constructor(
    private readonly api: KubeApi,
    private readonly owner: string,
    private readonly options: KubernetesWorkspacesOptions,
  ) {
    if (!owner || /[\r\n\0]/.test(owner))
      throw new EnvironmentError("policy_denied", "Workspace owner required");
  }

  async materialize(work: Work, definition: WorkspaceDefinition, signal: AbortSignal) {
    signal.throwIfAborted();
    const name = claimName(work.id);
    let pvc = await this.api.getPvc(name, signal);
    if (!pvc) {
      try {
        pvc = await this.api.createPvc(this.manifest(name, work.id, definition), signal);
      } catch (error) {
        // Full right now, not forbidden forever: the Work waits until a closed Work's folder is freed.
        if (
          error instanceof KubeError &&
          error.status === 403 &&
          /exceeded quota/i.test(error.message)
        )
          throw new CapacityUnavailable(
            `Kubernetes storage quota is full: free the folder of a closed Work. ${error.message}`,
          );
        if (!(error instanceof KubeError && error.status === 409)) throw error;
        pvc = await this.api.getPvc(name, signal); // concurrent idempotent create
      }
    }
    if (!pvc)
      throw new EnvironmentError("infrastructure", "Workspace claim disappeared during creation");
    this.verify(pvc, work.id, definition);
    if (pvc.metadata.labels[archivedLabel] === "true")
      await this.api.patchPvcLabels(name, { [archivedLabel]: "false" }, signal);
    return this.instance(work.id, definition.id, name, false);
  }

  private manifest(name: string, workId: string, definition: WorkspaceDefinition): PvcManifest {
    return {
      apiVersion: "v1",
      kind: "PersistentVolumeClaim",
      metadata: {
        name,
        labels: { [ownerLabel]: ownerHash(this.owner), [archivedLabel]: "false" },
        annotations: {
          [workAnnotation]: workId,
          [definitionAnnotation]: JSON.stringify(definition),
        },
      },
      spec: {
        accessModes: [this.options.accessMode],
        ...(this.options.storageClass ? { storageClassName: this.options.storageClass } : {}),
        resources: { requests: { storage: this.options.size } },
      },
    };
  }

  private verify(pvc: PvcManifest, workId: string, definition: WorkspaceDefinition) {
    if (
      pvc.metadata.labels[ownerLabel] !== ownerHash(this.owner) ||
      pvc.metadata.annotations[workAnnotation] !== workId ||
      pvc.metadata.annotations[definitionAnnotation] !== JSON.stringify(definition)
    )
      throw new EnvironmentError("policy_denied", "Workspace claim owner/definition mismatch");
  }

  private instance(workId: string, definitionId: string, claim: string, archived: boolean) {
    return {
      id: workKey(workId),
      workId,
      definitionId,
      location: claim,
      artifactRef: archived ? claim : null,
      state: archived ? "archived" : "ready",
    } satisfies WorkspaceInstance;
  }

  async restore(work: Work, workspace: WorkspaceInstance, signal: AbortSignal) {
    const definition = work.route.workspace;
    const pvc = await this.existing(work, workspace, definition, signal);
    if (pvc.metadata.labels[archivedLabel] === "true")
      await this.api.patchPvcLabels(pvc.metadata.name, { [archivedLabel]: "false" }, signal);
    return this.instance(work.id, definition.id, pvc.metadata.name, false);
  }

  /** Marks the claim as archived; the data stays until it is released. */
  async archive(work: Work, workspace: WorkspaceInstance, signal: AbortSignal) {
    const definition = work.route.workspace;
    const pvc = await this.existing(work, workspace, definition, signal);
    if (pvc.metadata.labels[archivedLabel] !== "true")
      await this.api.patchPvcLabels(pvc.metadata.name, { [archivedLabel]: "true" }, signal);
    return this.instance(work.id, definition.id, pvc.metadata.name, true);
  }

  /**
   * Deletes the claim of a Work whose workspace was archived. A claim that is not archived is never touched:
   * archiving is the step that says nobody needs the files any more.
   */
  async release(work: Work, workspace: WorkspaceInstance, signal: AbortSignal) {
    const pvc = await this.api.getPvc(claimName(work.id), signal);
    if (!pvc) return;
    this.verify(pvc, work.id, work.route.workspace);
    if (workspace.workId !== work.id || workspace.location !== pvc.metadata.name)
      throw new EnvironmentError("policy_denied", "Workspace does not belong to this Work");
    if (pvc.metadata.labels[archivedLabel] !== "true")
      throw new EnvironmentError("conflict", "Workspace claim is not archived");
    await this.api.deletePvc(pvc.metadata.name, signal);
  }

  /** Nothing to release here: the claim outlives the Work until it is archived and then released. */
  async finalize(work: Work, signal: AbortSignal) {
    await this.existing(work, undefined, work.route.workspace, signal);
  }

  private async existing(
    work: Work,
    workspace: WorkspaceInstance | undefined,
    definition: WorkspaceDefinition,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    const name = claimName(work.id);
    if (workspace && (workspace.workId !== work.id || workspace.location !== name))
      throw new EnvironmentError("policy_denied", "Workspace does not belong to this Work");
    const pvc = await this.api.getPvc(name, signal);
    if (!pvc) throw new EnvironmentError("infrastructure", "Workspace claim not found");
    this.verify(pvc, work.id, definition);
    return pvc;
  }
}
