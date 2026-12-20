import type { BackendCapabilities } from "@overlord/core/domain";

/** What the controller and the UI know about a registered backend (ADR 0007, punti 1, 4 e 6). */
export interface BackendEntry {
  key: string;
  capabilities: BackendCapabilities;
  /** Key of the workspace provider this backend works with, declared at registration. */
  workspaceProvider: string;
}

/** Registered backends and their declared pairing with a workspace provider. */
export class BackendCatalog {
  private readonly entries = new Map<string, BackendEntry>();
  constructor(entries: readonly BackendEntry[] = []) {
    for (const entry of entries) this.register(entry);
  }
  register(entry: BackendEntry) {
    this.entries.set(entry.key, entry);
  }
  get(key: string): BackendEntry | undefined {
    return this.entries.get(key);
  }
  list(): BackendEntry[] {
    return [...this.entries.values()];
  }
  /** True when the backend is registered and declares that its environments need a blueprint. */
  requiresBlueprint(key: string): boolean {
    return this.entries.get(key)?.capabilities.blueprint === "required";
  }
  /** Workspace provider key for the backend; an unregistered backend pairs with its own key. */
  workspaceProviderOf(key: string): string {
    return this.entries.get(key)?.workspaceProvider ?? key;
  }
}

/** A workspace without an explicit provider is a local directory. */
export const providerOf = (workspace: { provider?: string }) => workspace.provider ?? "directory";
