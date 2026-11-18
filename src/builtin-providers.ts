import { join } from "node:path";
import { ExecutionFailure, ScopedCredentials } from "@overlord/core/domain";
import {
  createGitHubAuthIntegration,
  GitHubIssueReplyPublisher,
  GitHubPullRequestPublisher,
} from "@overlord/github";
import type { GitHubAppAuth } from "@overlord/github";
import {
  createManagedLinearIntegration,
  LinearClient,
  LinearCommentPublisher,
  LinearExecutionPublisher,
  type LinearStore,
} from "@overlord/linear";
import { GitHubIssueIntake, slackHttp } from "./channels.js";
import { githubWebhookHttp, PullRequestFollower } from "./pr-follow.js";
import { createLinearIntake } from "./unified-linear.js";
import { SchedulePoller } from "./schedules.js";
import { githubReplyPublisher, slackReplyPublisher } from "./replies.js";
import { SlackReplyPublisher } from "./slack-reply.js";
import { webhookSourcesHttp } from "./webhook-source.js";
import type { Provider, ProviderHost } from "./providers.js";
import type { OrchestrationSettings } from "./orchestration-config.js";

/** GitHub: PR publisher, follow-ups on review/CI, issue intake and the App setup routes. */
export function githubProvider(
  auth: GitHubAppAuth,
  outbound: OrchestrationSettings["outboundIntegrations"],
): Provider {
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
    publishers(host) {
      host.publishers.set("github", publisher(host));
      for (const integration of outbound)
        if (integration.provider === "github") host.publishers.set(integration.id, publisher(host));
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
    http(host) {
      const secret = host.secret("GITHUB_WEBHOOK_SECRET");
      return [
        createGitHubAuthIntegration(auth, async () =>
          (await auth.listRepositories()).map((repo) => ({
            id: repo.fullName,
            repository: repo.cloneUrl,
          })),
        ),
        ...(secret
          ? [
              githubWebhookHttp(
                [
                  new PullRequestFollower(host.repository, host.followUp, host.execution),
                  new GitHubIssueIntake(host.createWork, host.execution),
                ],
                secret,
              ),
            ]
          : []),
      ];
    },
  };
}

/** Slack Events API: mention -> Work. Active only when the signing secret is set. */
export function slackProvider(): Provider {
  return {
    id: "slack",
    publishers(host) {
      host.publishers.set(
        slackReplyPublisher,
        new SlackReplyPublisher(() => {
          new ScopedCredentials().authorize("slack.write", host.execution());
          const token = host.secret("SLACK_BOT_TOKEN");
          if (!token) throw new ExecutionFailure("policy_denied", "Slack bot token unavailable");
          return token;
        }),
      );
    },
    http(host) {
      const signingSecret = host.secret("SLACK_SIGNING_SECRET");
      if (!signingSecret) return undefined;
      return slackHttp({
        signingSecret,
        botToken: host.secret("SLACK_BOT_TOKEN"),
        config: () => host.execution().channels?.slack,
        create: host.createWork,
      });
    },
  };
}

/** Any signed webhook described in `execution.webhooks`: no code needed to add a source. */
export function webhookProvider(): Provider {
  return {
    id: "webhooks",
    http: (host) =>
      webhookSourcesHttp({
        sources: () => host.execution().webhooks ?? [],
        secret: host.secret,
        create: host.createWork,
      }),
  };
}

/** Recurring Work from `execution.schedules` (cron, UTC). */
export function scheduleProvider(): Provider {
  return {
    id: "schedules",
    start: (host) =>
      new SchedulePoller(() => host.execution().schedules ?? [], host.createWork).start(),
  };
}

/** Linear: managed OAuth app, intake of issue events, comment publishers. */
export class LinearProvider implements Provider {
  readonly id = "linear";
  private managed?: Awaited<ReturnType<typeof createManagedLinearIntegration>>;
  constructor(
    private readonly dataDir: string,
    private readonly store: LinearStore,
    private readonly outbound: OrchestrationSettings["outboundIntegrations"],
  ) {}
  /** Execution-time access (tools, MCP); available once `http` has run. */
  get integration() {
    if (!this.managed) throw new Error("Linear provider not started");
    return this.managed;
  }
  publishers(host: ProviderHost) {
    for (const integration of this.outbound) {
      if (integration.provider !== "linear") continue;
      const client = () => {
        new ScopedCredentials().authorize("linear.write", host.execution());
        const token = host.secret(integration.tokenEnv);
        if (!token)
          throw new ExecutionFailure("policy_denied", "Linear outbound credential unavailable");
        return new LinearClient(token);
      };
      host.publishers.set(
        integration.id,
        new LinearCommentPublisher({
          findIssueComment: (id) => client().findIssueComment(id),
          createIssueCommentWithId: (id, issueId, body) =>
            client().createIssueCommentWithId(id, issueId, body),
        }),
      );
    }
  }
  async http(host: ProviderHost) {
    const intake = createLinearIntake(host.work(), this.store, host.publishers);
    this.managed = await createManagedLinearIntegration(
      join(this.dataDir, "state.db"),
      this.dataDir,
      intake,
    );
    for (const organizationId of this.store.installedOrganizations()) {
      await intake.installed(organizationId);
      host.publishers.set(
        "linear:" + organizationId,
        new LinearExecutionPublisher(organizationId, this.store, () => {
          new ScopedCredentials().authorize("linear.write", host.execution());
          return this.managed!.executionClient(organizationId);
        }),
      );
    }
    return this.managed;
  }
}
