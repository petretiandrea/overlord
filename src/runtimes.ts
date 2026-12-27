/**
 * The agent runtimes of this installation. A new runtime is its package plus one entry in
 * `builtinRuntimes`: validation, login leases, readiness, HTTP and console all derive from it.
 */
import { claudeRuntime } from "@overlord/claude";
import { codexRuntime } from "@overlord/codex";
import {
  AgentLoginLease,
  type AgentRuntime,
  type RuntimeCommand,
  type RuntimeHost,
  type RuntimeInstance,
  type RuntimeRegistration,
  type RuntimeSession,
} from "@overlord/core/application";
import { loginCredential, RuntimeCatalog } from "@overlord/core/domain";

export const builtinRuntimes = new RuntimeCatalog<RuntimeRegistration>([
  codexRuntime,
  claudeRuntime,
]);

/** What the controller gives every running runtime. */
export interface RuntimeController {
  execute: RuntimeCommand;
  /** Throws unless policy lets executions use this credential. */
  authorize(credential: string): void;
  gitIdentity(): Promise<RuntimeSession["gitIdentity"]>;
  /** The execution-scoped tools and the token that opens them. */
  tools(executionId: string): RuntimeSession["tools"];
}

function runtimeHost(runtime: string, controller: RuntimeController): RuntimeHost {
  return {
    execute: controller.execute,
    session: async (request, load) => {
      controller.authorize(loginCredential(runtime));
      const loaded = await load();
      return {
        ...loaded,
        gitIdentity: await controller.gitIdentity(),
        tools: controller.tools(request.executionId),
      };
    },
  };
}

export function createRuntimes(catalog: RuntimeCatalog<RuntimeRegistration>, dataDir: string) {
  const instances = new Map<string, RuntimeInstance>(
    catalog.all().map((registration) => [registration.id, registration.create({ dataDir })]),
  );
  return {
    catalog,
    instance: (id: string) => instances.get(id),
    /** One lease for every runtime whose login cannot be shared without limit (ADR 0009). */
    leases: catalog
      .all()
      .flatMap(({ id, name, loginConcurrency }) =>
        loginConcurrency ? [new AgentLoginLease(id, { name, limit: loginConcurrency })] : [],
      ),
    /** The runtimes the scheduler runs. */
    start(controller: RuntimeController): Map<string, AgentRuntime> {
      return new Map(
        [...instances].map(([id, instance]) => [id, instance.runtime(runtimeHost(id, controller))]),
      );
    },
  };
}
export type Runtimes = ReturnType<typeof createRuntimes>;
