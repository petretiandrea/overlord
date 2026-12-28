# 0025 A finished Work's workspace is released: archived, then deleted

Status: accepted. Replaces point 8 of [0012](0012-risorse-quote-kubernetes.md) ("no automatic cleanup of archived PVCs").

## Context

Every Work claims a workspace volume (a 10Gi PVC on Kubernetes) that outlives the Work. Retention could archive it,
which only put a label on the claim, and nothing ever deleted it. On the first cluster six Works filled the 60Gi
storage quota of the agents namespace; from then on every new Work failed while creating its workspace, with a generic
"Execution failed; review required" because the quota error is a Kubernetes error, not an Overlord one.

## Decision

1. **Two steps, one after the other.** Retention archives the workspace of a closed Work after `archiveAfterMs`
   (unchanged), then releases it after `releaseAfterMs` from the closure (default 7 days). Releasing needs the
   workspace to be archived already: archiving stays the step that says nobody needs the files any more.
2. **`WorkspaceManager.release` is optional.** A provider that does not implement it keeps archived workspaces until an
   operator removes them (the directory provider of Compose/DinD). The Kubernetes provider deletes the PVC, and only
   after checking the owner and Work annotations and that the claim is labelled archived. A claim that is already gone
   is not an error.
3. **A released workspace is forgotten.** The workspace row is deleted, so a Work that is reopened later materializes a
   new, empty workspace and clones its repositories again. The audit log keeps a `workspace.release` line.
4. **The controller may now delete PVCs** in the agents namespace (Role verb `delete` on `persistentvolumeclaims`, and
   the readiness check asks for it). It still cannot list them.
5. **Both times are settings** (`workspaceRetention.archiveAfterMs`, `.releaseAfterMs`), editable in the console and
   read at each pass (ADR 0023). Retention stays off until `workspaceRetention.enabled` is set.

## Consequences

- The disk and the quota are freed without anybody running `kubectl`.
- Anything that was only in a released workspace is lost: unpushed branches, local files. Delivered work is on the
  remote by then.
- Raising `releaseAfterMs` keeps the files longer at the cost of quota; setting it to 0 releases as soon as the
  workspace is archived.
