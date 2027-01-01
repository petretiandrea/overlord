import { randomUUID } from "node:crypto";
import type { GitCheckouts } from "@overlord/core/adapters/git-checkouts";
import {
  createFailureLogger,
  ExecutionScheduler,
  type AgentRunRequest,
  type Command,
  type ExternalActionPublisher,
  type SchedulerOptions,
  type StepGate,
} from "@overlord/core/application";
import { ExecutionFailure, ScopedCredentials } from "@overlord/core/domain";
import { KnowledgeInstructions, type KnowledgeStore } from "../knowledge.js";
import { RegistryInstructions, registryPlaybooks, taskAgent } from "../registry-agents.js";
import type { RepositoryRules } from "../repository-rules.js";
import type { createRuntimes, RuntimeController } from "../runtimes.js";
import type { EnvironmentChecks } from "../checks.js";
import { createTaskExecution, liveProfilePolicies } from "../work/task-execution.js";
import type { Compute } from "./compute.js";
import type { Settings } from "./settings.js";
import type { Storage } from "./storage.js";

/** The one execution scheduler of the controller (ADR 0026: one engine for every Work). */
export function createScheduler(options: Parameters<typeof schedulerOptions>[0]) {
  return new ExecutionScheduler(schedulerOptions(options));
}

/** What the scheduler runs on: the agent runtimes, their instructions and the Tasks of a plan. */
export function schedulerOptions(options: {
  storage: Storage;
  settings: Settings;
  compute: Compute;
  runtimes: ReturnType<typeof createRuntimes>;
  knowledge: KnowledgeStore;
  checkouts: GitCheckouts;
  checks: EnvironmentChecks;
  rules: RepositoryRules;
  gate: StepGate;
  publishers: ReadonlyMap<string, ExternalActionPublisher>;
  gitIdentity: RuntimeController["gitIdentity"];
  issueTools: RuntimeController["tools"];
}): SchedulerOptions {
  const { storage, settings, compute, runtimes, checkouts } = options;
  const { stores, registry, profiles, plans, requirements } = storage;
  const { backends, resources } = compute;
  const { execution } = settings;
  const credentials = new ScopedCredentials();
  const runOnBackend = (request: AgentRunRequest, command: Command, signal: AbortSignal) => {
    const backend = backends.get(request.environment.backend);
    if (!backend)
      throw new ExecutionFailure("unsupported_capability", "Execution backend not registered");
    return backend.exec(request.environment, command, signal);
  };
  return {
    stores,
    resources,
    runtimes: runtimes.start({
      execute: runOnBackend,
      authorize: (credential) => credentials.authorize(credential, execution()),
      gitIdentity: options.gitIdentity,
      tools: options.issueTools,
    }),
    publishers: options.publishers,
    instructions: new KnowledgeInstructions(
      new RegistryInstructions(registry),
      options.knowledge,
      stores.works,
      execution,
      () => registryPlaybooks(registry),
      (work) => options.rules(resources.workspace(work.id)?.repositories ?? []),
    ),
    newId: randomUUID,
    config: execution,
    loginLeases: runtimes.leases,
    tasks: createTaskExecution({
      plans,
      requirements: (workId) => requirements.list(workId),
      workspace: (workId) => resources.workspace(workId),
      checkouts,
      verification: {
        checks: options.checks,
        savePlan: (plan, revision, now) => plans.savePlan(plan, revision, now),
        maxCorrections: (work) =>
          liveProfilePolicies(profiles, work)?.maxFeedbackCorrections ?? execution().maxFollowUps,
      },
      gate: options.gate,
      // The Profile's current version, so the parallelism changes on a running Work.
      parallelism: (work) => liveProfilePolicies(profiles, work)?.maxParallelTasks,
      budget: (work) => liveProfilePolicies(profiles, work)?.budget,
      agent: taskAgent(registry, (work) => profiles.getProfile(work.route.profileId)),
    }),
    // Controller secrets taken from the environment are removed from the logged causes by value.
    failures: createFailureLogger(
      Object.entries(process.env).flatMap(([name, value]) =>
        /TOKEN|SECRET|PASSWORD|API_KEY|PRIVATE_KEY/.test(name) && value && value.length >= 8
          ? [value]
          : [],
      ),
    ),
  };
}
