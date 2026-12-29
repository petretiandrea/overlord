import { ExecutionFailure, ScopedCredentials, type ExecutionConfig } from "@overlord/core/domain";
import { GitHubAppApiError, type GitHubAppAuth, type GitHubPermissions } from "@overlord/github";

/** What an agent's token may do when neither the settings nor a repository override says otherwise. */
const DEFAULT_AGENT_PERMISSIONS = { contents: "write", pull_requests: "write" };

/**
 * Which GitHub credentials exist for whom, under the execution settings in force at each use. Clone and publication
 * checks read; an agent gets a fresh token only when the settings allow it to write.
 */
export function githubPermissionPolicy(
  githubAuth: GitHubAppAuth,
  execution: () => ExecutionConfig,
) {
  return {
    /** The token Overlord itself clones and checks publications with. */
    async checkoutLease(repository: string) {
      new ScopedCredentials().authorize("repository.write", execution());
      // Clone and publication checks only read the repository.
      return githubAuth.lease(repository, { permissions: { contents: "read" } });
    },
    /** The tokens an agent may ask for during an execution. */
    agentCredentials: {
      available: () =>
        execution().allowedCredentials.includes("github.write") &&
        execution().allowedCredentials.includes("repository.write") &&
        execution().allowedActions.includes("github.cli"),
      issue: (repository: string) => {
        const github = execution().github;
        const name = repository.replace(/^https:\/\/github.com\//, "").replace(/\.git$/, "");
        const override = Object.entries(github?.repositories ?? {}).find(
          ([key]) => key.toLowerCase() === name.toLowerCase(),
        )?.[1];
        return githubAuth.lease(repository, {
          permissions: (override ??
            github?.permissions ??
            DEFAULT_AGENT_PERMISSIONS) as GitHubPermissions,
          fresh: true,
        });
      },
    },
    /** The identity agents commit as; a lookup that cannot succeed is told apart from one worth retrying. */
    async botIdentity() {
      try {
        return await githubAuth.gitIdentity();
      } catch (error) {
        if (error instanceof GitHubAppApiError)
          throw new ExecutionFailure(
            (error.status === 401 || error.status === 403) && !error.rateLimited
              ? "policy_denied"
              : "infrastructure",
            `GitHub App identity lookup failed (${error.status})${error.rateLimited ? ": API rate limit exceeded" : ": verify App access and active installation"}`,
            error.rateLimited || error.status >= 500,
          );
        throw error;
      }
    },
  };
}
