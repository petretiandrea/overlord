import {
  describePlan,
  WorkReconciler,
  type EnvironmentService,
  type ExecutionScheduler,
  type ExternalActionPublisher,
} from "@overlord/core/application";
import type { GitHubAppAuth } from "@overlord/github";
import type { HttpExtension } from "@overlord/provider";
import { unifiedWorkHttp } from "../http/work.js";
import type { PlanViewOptions } from "../http/work-plan.js";
import { githubToolchainDetector } from "../toolchain.js";
import { WorkCommands } from "../work/commands.js";
import { UnifiedWorkService } from "../work/service.js";
import type { Compute } from "./compute.js";
import type { Settings } from "./settings.js";
import type { Storage } from "./storage.js";

/** The Work module: the service every intake goes through, the owner's commands and the Work routes. */
export function wireWork(options: {
  storage: Storage;
  settings: Settings;
  compute: Compute;
  resources: EnvironmentService;
  scheduler: ExecutionScheduler;
  githubAuth: GitHubAppAuth;
  planView: PlanViewOptions;
  publishers: Map<string, ExternalActionPublisher>;
}): { work: UnifiedWorkService; commands: WorkCommands; route: HttpExtension } {
  const { storage, settings, scheduler, githubAuth } = options;
  const work = new UnifiedWorkService(storage.stores, settings.configuration, {
    scheduler,
    detectToolchains: githubToolchainDetector((repository) =>
      githubAuth.lease(repository, { permissions: { contents: "read" } }),
    ),
    backends: options.compute.catalog,
  });
  const commands = new WorkCommands({
    works: storage.stores.works,
    configuration: settings.configuration,
    scheduler,
    intake: work,
  });
  const route: HttpExtension = {
    protectedRouter: unifiedWorkHttp(
      work,
      options.resources,
      (entry) => describePlan(options.planView, entry),
      new WorkReconciler(storage.stores, options.publishers),
    ),
    close: async () => {},
  };
  return { work, commands, route };
}
