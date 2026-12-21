import { open, readFile, rename, unlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { EnvironmentError, type AgentDefinition } from "@overlord/core/domain";
import {
  automationKeys,
  orchestrationConfigSchema,
  type OrchestrationSettings,
} from "./orchestration-config.js";

/** Settings without the automation keys, which are the only `execution` part editable live. */
const frozen = (settings: OrchestrationSettings) => ({
  ...settings,
  execution: Object.fromEntries(
    Object.entries(settings.execution).filter(
      ([key]) => !(automationKeys as readonly string[]).includes(key),
    ),
  ),
});

export interface BindingConfigurationStore {
  load(): Promise<OrchestrationSettings>;
  update(
    id: string,
    binding: unknown | null,
    expectedRevision: number,
  ): Promise<OrchestrationSettings>;
  updateRouting?(
    change: (settings: OrchestrationSettings) => void,
    expectedRevision: number,
  ): Promise<OrchestrationSettings>;
}

/** Only routing bindings may change without restarting runtime/security adapters. */
export class FileBindingConfigurationStore implements BindingConfigurationStore {
  private current: OrchestrationSettings;
  /** Called after a change was saved, so running components can adopt the live-editable parts. */
  onChange?: (settings: OrchestrationSettings) => void;
  constructor(
    private readonly path: string,
    private readonly startup: OrchestrationSettings,
    private readonly agents?: () => AgentDefinition[],
  ) {
    this.current = startup;
  }
  peek() {
    return structuredClone(this.current);
  }
  async load() {
    const raw = JSON.parse(await readFile(this.path, "utf8"));
    if (this.agents && raw.agents?.length)
      throw new EnvironmentError(
        "policy_denied",
        "Manage agents in Agents; shared configuration must not define a second agent catalog",
      );
    const current = orchestrationConfigSchema.parse(
      this.agents ? { ...raw, agents: this.agents() } : raw,
    );
    const globals = (settings: OrchestrationSettings) =>
      Object.fromEntries(
        Object.entries(frozen(settings)).filter(
          ([key]) =>
            !["bindings", "revision", "integrations", "workspaces", "environments"].includes(key) &&
            !(this.agents && key === "agents"),
        ),
      );
    if (!isDeepStrictEqual(globals(current), globals(this.startup)))
      throw new EnvironmentError(
        "conflict",
        "Restart required for definition, backend or security changes",
      );
    this.current = current;
    return current;
  }
  async update(id: string, input: unknown | null, expectedRevision: number) {
    return this.updateRouting((current) => {
      const existing = current.bindings.find((binding) => binding.id === id);
      if (input === null && !existing) throw new EnvironmentError("not_found", "Binding not found");
      if (
        input !== null &&
        (!input || typeof input !== "object" || (input as { id?: unknown }).id !== id)
      )
        throw new EnvironmentError("policy_denied", "Binding ID must match route");
      current.bindings = current.bindings.filter((binding) => binding.id !== id);
      if (input !== null)
        current.bindings.push({
          ...input,
          version: (existing?.version ?? 0) + 1,
        } as OrchestrationSettings["bindings"][number]);
    }, expectedRevision);
  }
  async updateRouting(change: (settings: OrchestrationSettings) => void, expectedRevision: number) {
    const lockPath = `${this.path}.lock`;
    const lock = await open(lockPath, "wx", 0o600).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "EEXIST")
        throw new EnvironmentError(
          "conflict",
          "Configuration writer lock exists; retry or inspect abandoned lock",
        );
      throw error;
    });
    const temporary = `${this.path}.${randomUUID()}.next`;
    try {
      const current = await this.load();
      if (current.revision !== expectedRevision)
        throw new EnvironmentError(
          "conflict",
          "Configuration revision changed; reload before saving",
        );
      const updated = structuredClone(current);
      change(updated);
      const security = (settings: OrchestrationSettings) =>
        Object.fromEntries(
          Object.entries(frozen(settings)).filter(
            ([key]) =>
              !["revision", "bindings", "integrations", "workspaces", "environments"].includes(key),
          ),
        );
      if (!isDeepStrictEqual(security(updated), security(current)))
        throw new EnvironmentError(
          "policy_denied",
          "Routing changes cannot change agents, runtime registration or security permissions",
        );
      const next = orchestrationConfigSchema.parse({
        ...updated,
        revision: current.revision + 1,
      });
      const file = await open(temporary, "wx", 0o600);
      try {
        await file.writeFile(
          `${JSON.stringify(this.agents ? { ...next, agents: [] } : next, null, 2)}\n`,
        );
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(temporary, this.path);
      this.current = next;
      this.onChange?.(next);
      return next;
    } finally {
      await lock.close();
      await unlink(temporary).catch(() => {});
      await unlink(lockPath);
    }
  }
}
