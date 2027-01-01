import { z } from "zod";
import { ExecutionFailure, ScopedCredentials } from "@overlord/core/domain";
import type { Provider, ProviderHost } from "@overlord/provider";
import type { GitHubAppAuth } from "./auth.js";
import { createGitHubAuthIntegration } from "./http.js";
import { GitHubPullRequestPublisher } from "./action-publisher.js";
import { GitHubIssueReplyPublisher } from "./reply-publisher.js";
import { GitHubIssueIntake, githubReplyPublisher } from "./issue-intake.js";
import { githubWebhookHttp, PullRequestFollower } from "./pr-follow.js";

/** The files the annotations of a check run point at (first page). */
async function checkRunFiles(token: string, repository: string, checkRunId: number) {
  const response = await fetch(
    `https://api.github.com/repos/${repository}/check-runs/${checkRunId}/annotations?per_page=100`,
    {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json" },
      signal: AbortSignal.timeout(5000),
    },
  );
  if (!response.ok) return [];
  return ((await response.json()) as { path?: unknown }[]).flatMap((entry) =>
    typeof entry.path === "string" ? [entry.path] : [],
  );
}

/** The last part of an Actions job log, which can be very large. */
async function actionsJobLog(token: string, repository: string, jobId: number) {
  const response = await fetch(
    `https://api.github.com/repos/${repository}/actions/jobs/${jobId}/logs`,
    {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json" },
      signal: AbortSignal.timeout(5000),
    },
  );
  if (!response.ok || !response.body) return "";
  const decoder = new TextDecoder();
  let tail = "";
  for await (const chunk of response.body)
    tail = (tail + decoder.decode(chunk, { stream: true })).slice(-256 * 1024);
  return tail + decoder.decode();
}

/** GitHub: PR publisher, follow-ups on review/CI, issue intake and the App setup routes. */
export function githubProvider(auth: GitHubAppAuth): Provider {
  /** GITHUB_WEBHOOK_SECRET wins; otherwise the secret saved with the app from the console. */
  const webhookSecret = (host: { secret(name: string): string | undefined }) =>
    host.secret("GITHUB_WEBHOOK_SECRET") || auth.webhookSecret();
  const publisher = (host: ProviderHost) =>
    new GitHubPullRequestPublisher(async (repository) => {
      new ScopedCredentials().authorize("github.write", host.execution());
      const lease = await auth.lease(repository, {
        permissions: { pull_requests: "write", contents: "read" },
      });
      if (!lease)
        throw new ExecutionFailure(
          "policy_denied",
          "Repository-scoped GitHub credential unavailable",
        );
      return lease.token;
    });
  return {
    id: "github",
    descriptor: {
      name: "GitHub",
      channel: {
        title: "GitHub (/overlord comment or overlord label)",
        usersLabel: "Allowed GitHub logins",
        replyWhere: "comment on the issue",
        ruleLabel: "GitHub issues",
        repositories: true,
      },
    },
    config: {
      outbound: z.strictObject({ id: z.string().min(1), provider: z.literal("github") }),
    },
    status: (host) => ({
      id: "github",
      label: "GitHub",
      configured: !!webhookSecret(host),
      checks: [
        {
          name: "GitHub webhook secret",
          ok: !!webhookSecret(host),
          hint: "Set it in Integrations > GitHub > Pull request feedback, or with GITHUB_WEBHOOK_SECRET; without it, no follow-ups on PRs or issues.",
        },
      ],
      endpoints: [{ label: "GitHub App webhook", path: "/github/webhook" }],
      activity: [],
    }),
    followsPullRequests: (host) => !!webhookSecret(host),
    publishers(host) {
      host.publishers.set("github", publisher(host));
      host.publishers.set(
        githubReplyPublisher,
        new GitHubIssueReplyPublisher(async (repository) => {
          new ScopedCredentials().authorize("github.write", host.execution());
          const lease = await auth.lease(`https://github.com/${repository}.git`, {
            permissions: { issues: "write", contents: "read" },
          });
          if (!lease)
            throw new ExecutionFailure(
              "policy_denied",
              "Repository-scoped GitHub credential unavailable",
            );
          return lease.token;
        }),
      );
    },
    outbound: (host, integrations) =>
      integrations.map((integration) => [integration.id, publisher(host)]),
    http(host) {
      return [
        createGitHubAuthIntegration(
          auth,
          async () =>
            (await auth.listRepositories()).map((repo) => ({
              id: repo.fullName,
              repository: repo.cloneUrl,
            })),
          () => host.secret("GITHUB_WEBHOOK_SECRET") || undefined,
        ),
        githubWebhookHttp(
          [
            new PullRequestFollower(host.stores, host.signal, host.execution, {
              plans: host.plans,
              maxCorrections: (work) => host.maxCorrections?.(work),
              feedbackMode: (work) => host.feedbackMode?.(work),
              annotatedFiles: async (repository, checkRunId) => {
                new ScopedCredentials().authorize("github.write", host.execution());
                const lease = await auth.lease(`https://github.com/${repository}.git`, {
                  permissions: { checks: "read", contents: "read" },
                });
                return lease ? checkRunFiles(lease.token, repository, checkRunId) : [];
              },
              jobLog: async (repository, jobId) => {
                new ScopedCredentials().authorize("github.write", host.execution());
                const lease = await auth.lease(`https://github.com/${repository}.git`, {
                  permissions: { actions: "read", contents: "read" },
                });
                return lease ? actionsJobLog(lease.token, repository, jobId) : "";
              },
              requestClose: (workId) => host.requestClose?.(workId),
            }),
            new GitHubIssueIntake(host.ingest, host.execution),
          ],
          () => webhookSecret(host),
        ),
      ];
    },
  };
}
