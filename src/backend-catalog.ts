import type { EnvironmentImages, ExecutionBackend } from "@overlord/core/application";
import type {
  BackendCapabilities,
  EnvironmentBlueprint,
  ReadinessCheck,
} from "@overlord/core/domain";

/** What the controller and the UI know about a registered backend (ADR 0007, punti 1, 4 e 6). */
export interface BackendEntry {
  key: string;
  capabilities: BackendCapabilities;
  /** Key of the workspace provider this backend works with, declared at registration. */
  workspaceProvider: string;
  /** The backend's own optional ports (ADR 0007, punti 3 e 5); absent = nothing to validate or probe. */
  validateDefinition?: ExecutionBackend["validateDefinition"];
  preflight?: ExecutionBackend["preflight"];
  preflightEnvironment?: ExecutionBackend["preflightEnvironment"];
  /** Image check/preparation; absent when the backend has no image concept (ADR 0007, punto 2). */
  images?: EnvironmentImages;
  /**
   * The backend cannot install toolchains: detection swaps this agent image for its published
   * toolchain variant instead of adding install steps (ADR 0007, 0008).
   */
  toolchainVariants?: { agentImage: string };
}

/** Registered backends and their declared pairing with a workspace provider. */
export class BackendCatalog {
  private readonly entries = new Map<string, BackendEntry>();
  private readonly readiness = new Map<string, ReadinessCheck[]>();
  constructor(entries: readonly BackendEntry[] = []) {
    for (const entry of entries) this.register(entry);
  }
  register(entry: BackendEntry) {
    this.entries.set(entry.key, entry);
    this.readiness.delete(entry.key);
  }
  unregister(key: string) {
    this.entries.delete(key);
    this.readiness.delete(key);
  }
  get(key: string): BackendEntry | undefined {
    return this.entries.get(key);
  }
  list(): BackendEntry[] {
    return [...this.entries.values()];
  }
  /**
   * Runs once the preflight of every backend, or of those in `keys`. Problems go to the log and are kept for the spawn check;
   * nothing here throws, so a failing preflight never stops the controller (ADR 0007, punto 5).
   */
  async runPreflights(signal: AbortSignal, log: (line: string) => void, keys?: readonly string[]) {
    for (const entry of this.entries.values()) {
      if (!entry.preflight || (keys && !keys.includes(entry.key))) continue;
      let checks: ReadinessCheck[];
      try {
        checks = await entry.preflight(signal);
      } catch (error) {
        checks = [
          {
            id: "preflight",
            label: "Backend check",
            status: "problem",
            detail: `The preflight failed: ${error instanceof Error ? error.message : String(error)}`,
          },
        ];
      }
      // Removed or replaced while the preflight ran: its answer is about another machine.
      if (this.entries.get(entry.key) !== entry) continue;
      this.readiness.set(entry.key, checks);
      for (const check of checks)
        if (check.status === "problem" || check.status === "warning")
          log(
            `Backend ${entry.key}: ${check.label}: ${check.detail}${check.fix ? ` ${check.fix}` : ""}`,
          );
    }
  }
  /** What the last preflight found for this backend. */
  readinessOf(key: string): ReadinessCheck[] {
    return this.readiness.get(key) ?? [];
  }
  /** The backend's per-environment probe, run before a spawn; never throws. */
  async checkEnvironment(
    key: string,
    blueprint: EnvironmentBlueprint,
    signal: AbortSignal,
  ): Promise<ReadinessCheck[]> {
    const probe = this.entries.get(key)?.preflightEnvironment;
    if (!probe) return [];
    try {
      return await probe(blueprint, signal);
    } catch (error) {
      return [
        {
          id: "environment-probe",
          label: "Environment check on the backend",
          status: "warning",
          detail: `The check failed: ${error instanceof Error ? error.message : String(error)}`,
        },
      ];
    }
  }
  /** True when the backend is registered and declares that its environments need a blueprint. */
  requiresBlueprint(key: string): boolean {
    return this.entries.get(key)?.capabilities.blueprint === "required";
  }
  /** The backend's image port, if it has one. */
  imagesOf(key: string): EnvironmentImages | undefined {
    return this.entries.get(key)?.images;
  }
  /** Workspace provider key for the backend; an unregistered backend pairs with its own key. */
  workspaceProviderOf(key: string): string {
    return this.entries.get(key)?.workspaceProvider ?? key;
  }
}

/** A workspace without an explicit provider is a local directory. */
export const providerOf = (workspace: { provider?: string }) => workspace.provider ?? "directory";

/** The catalog entry of a backend: its own optional ports plus what it declares at registration. */
export function backendEntry(
  key: string,
  backend: ExecutionBackend,
  declared: Pick<BackendEntry, "workspaceProvider" | "images" | "toolchainVariants">,
): BackendEntry {
  return {
    key,
    capabilities: backend.capabilities(),
    workspaceProvider: declared.workspaceProvider,
    validateDefinition: backend.validateDefinition?.bind(backend),
    preflight: backend.preflight?.bind(backend),
    preflightEnvironment: backend.preflightEnvironment?.bind(backend),
    ...(declared.images ? { images: declared.images } : {}),
    ...(declared.toolchainVariants ? { toolchainVariants: declared.toolchainVariants } : {}),
  };
}
