import { createHash } from "node:crypto";
import { GitCheckouts } from "@overlord/core/adapters/git-checkouts";
import { WorkRepositories, type ExecutionScheduler } from "@overlord/core/application";
import { ExecutionFailure } from "@overlord/core/domain";
import type { GitHubAppAuth } from "@overlord/github";
import { stepMode } from "../approval.js";
import { EnvironmentChecks } from "../checks.js";
import type { KnowledgeStore } from "../knowledge.js";
import type { githubPermissionPolicy } from "../permission-policy.js";
import type { ProviderHost } from "@overlord/provider";
import type { ProviderRegistry } from "../providers.js";
import { repositoryPolicy } from "../repository-policy.js";
import { repositoryTools } from "../repository-tools.js";
import { assignableAgents, planAgentProblem } from "../task-agents.js";
import { liveProfilePolicies, worktreeKeyOf } from "../work/task-execution.js";
import { WorkTools } from "../work/tools.js";
import type { Compute } from "./compute.js";
import type { Storage } from "./storage.js";

/** The tools an execution can call, and the checkouts they work on. */
export function wireTools(options: {
  storage: Storage;
  resources: Compute["resources"];
  githubAuth: GitHubAppAuth;
  permissions: ReturnType<typeof githubPermissionPolicy>;
  providers: ProviderRegistry;
  providerHost: ProviderHost;
  knowledge: KnowledgeStore;
  /** Built after the tools, so it is asked for at each use. */
  scheduler: () => ExecutionScheduler;
}) {
  const { storage, resources, githubAuth, permissions, providers, providerHost } = options;
  const { stores, profiles, approvals } = storage;
  const checkouts = new GitCheckouts((executionId, command, signal) => {
    const execution = stores.executions.getExecution(executionId);
    if (!execution) throw new ExecutionFailure("policy_denied", "Execution unavailable");
    return resources.execute(execution.workId, executionId, command, signal);
  }, permissions.checkoutLease);
  const policy = repositoryPolicy({ profiles, approvals });
  const repositories = new WorkRepositories(
    stores,
    resources,
    { list: () => githubAuth.listRepositories() },
    checkouts,
    (value) => createHash("sha256").update(value).digest("hex"),
    (work, repository) => policy.checkoutRefused(work, repository),
  );
  const checks = new EnvironmentChecks(
    stores,
    resources,
    (work) => liveProfilePolicies(profiles, work)?.requireVerification ?? false,
    (execution) => worktreeKeyOf(storage.plans, execution),
  );
  const tools = repositoryTools({
    stores,
    repositories,
    url: () => {
      const url = process.env.OVERLORD_EXECUTION_TOOLS_URL;
      if (!url)
        throw new ExecutionFailure(
          "policy_denied",
          "OVERLORD_EXECUTION_TOOLS_URL required for repository tools",
        );
      return url.replace(/\/$/, "");
    },
    actions: new WorkTools({
      stores,
      resources,
      scheduler: options.scheduler,
      source: (work) => providers.sourceLink(providerHost, work),
      checks,
      publishBlocked: policy.publishBlocked,
      knowledge: options.knowledge,
      publication: (executionId, checkoutId, signal) =>
        repositories.confirmPublished(executionId, checkoutId, signal),
      plans: storage.plans,
      requirements: storage.requirements,
      agentProblem: (operations, work) =>
        planAgentProblem(operations, work, storage.registry, (entry) =>
          profiles.getProfile(entry.route.profileId),
        ),
      agents: (work) =>
        assignableAgents(storage.registry, profiles.getProfile(work.route.profileId)),
      prBlocked: policy.prBlocked,
    }),
    mcp: (work) => providers.mcp(providerHost, work),
    github: permissions.agentCredentials,
    checks,
    publishBlocked: policy.publishBlocked,
    feedbackSignals: (work) =>
      providers.followsPullRequests(providerHost) &&
      stepMode("feedback", liveProfilePolicies(profiles, work)?.autonomy) !== "off",
  });
  return { checkouts, checks, tools };
}
