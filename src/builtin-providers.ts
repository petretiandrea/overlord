import { join } from "node:path";
import { z } from "zod";
import {
  ExecutionFailure,
  ScopedCredentials,
  allowsExternalWrite,
  type Work,
} from "@overlord/core/domain";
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
import { nextRun, SchedulePoller } from "./schedules.js";
import { githubReplyPublisher, slackReplyPublisher } from "./replies.js";
import { SlackReplyPublisher } from "./slack-reply.js";
import { webhookSourcesHttp } from "./webhook-source.js";
import type {
  OutboundIntegrations,
  Provider,
  ProviderHost,
  ProviderStatus,
  WorkIntegration,
} from "@overlord/provider";
import type { ExternalActionPublisher } from "@overlord/core/application";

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
            }),
            new GitHubIssueIntake(host.ingest, host.execution),
          ],
          () => webhookSecret(host),
        ),
      ];
    },
  };
}

/** Slack Events API: mention -> Work. Active only when the signing secret is set. */
export function slackProvider(): Provider {
  return {
    id: "slack",
    descriptor: {
      name: "Slack",
      channel: {
        title: "Slack (bot mention)",
        usersLabel: "Allowed Slack user IDs",
        replyWhere: "thread",
        ruleLabel: "Slack mentions",
      },
    },
    status: (host) => ({
      id: "slack",
      label: "Slack",
      configured: !!host.secret("SLACK_SIGNING_SECRET"),
      checks: [
        { name: "SLACK_SIGNING_SECRET", ok: !!host.secret("SLACK_SIGNING_SECRET") },
        {
          name: "SLACK_BOT_TOKEN",
          ok: !!host.secret("SLACK_BOT_TOKEN"),
          hint: "Needed to reply in the thread.",
        },
      ],
      endpoints: [{ label: "Events API (Request URL)", path: "/slack/events" }],
      activity: [],
    }),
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
        mayPost: () =>
          host.execution().allowedCredentials.includes("slack.write") &&
          allowsExternalWrite("reply.post", host.execution()),
        ingest: host.ingest,
      });
    },
  };
}

/** Any signed webhook described in `execution.webhooks`: no code needed to add a source. */
export function webhookProvider(): Provider {
  const seen = new Map<string, { at: string; result: string }>();
  return {
    id: "webhooks",
    descriptor: { name: "Generic webhooks" },
    status: (host) => {
      const sources = host.execution().webhooks ?? [];
      return {
        id: "webhooks",
        label: "Generic webhooks",
        configured:
          sources.length > 0 && sources.every((source) => !!host.secret(source.secretEnv)),
        checks: sources.map((source) => ({
          name: source.secretEnv,
          ok: !!host.secret(source.secretEnv),
          hint: `Secret for source ${source.id}`,
        })),
        endpoints: sources.map((source) => ({
          label: source.id,
          path: `/webhooks/${source.id}`,
        })),
        activity: sources.map((source) => ({ id: source.id, ...seen.get(source.id) })),
      };
    },
    http: (host) =>
      webhookSourcesHttp({
        sources: () => host.execution().webhooks ?? [],
        secret: host.secret,
        ingest: host.ingest,
        onDelivery: (id, result) => void seen.set(id, { at: new Date().toISOString(), result }),
      }),
  };
}

/** Recurring Work from `execution.schedules` (cron, UTC). */
export function scheduleProvider(): Provider {
  let poller: SchedulePoller | undefined;
  return {
    id: "schedules",
    descriptor: { name: "Schedules" },
    status: (host) => {
      const schedules = host.execution().schedules ?? [];
      return {
        id: "schedules",
        label: "Schedules",
        configured: !!poller,
        checks: [],
        endpoints: [],
        activity: schedules.map((schedule) => ({
          id: schedule.id,
          at: poller?.lastStarted.get(schedule.id),
          result: schedule.enabled
            ? `next: ${nextRun(schedule.cron, Date.now()) ?? "—"}`
            : "paused",
        })),
      };
    },
    start: (host) => {
      poller = new SchedulePoller(() => host.execution().schedules ?? [], host.ingest);
      return poller.start();
    },
  };
}

/** Linear: managed OAuth app, intake of issue events, comment publishers. */
export class LinearProvider implements Provider {
  readonly id = "linear";
  readonly descriptor = {
    name: "Linear",
    requestTag: "user-request",
    intakeChoicesPath: "/linear/trigger-catalog",
  };
  readonly config = {
    outbound: z.strictObject({
      id: z.string().min(1),
      provider: z.literal("linear"),
      tokenEnv: z.string().regex(/^[A-Z][A-Z0-9_]+$/),
    }),
  };
  status(_host: ProviderHost): ProviderStatus {
    const organizations = this.store.installedOrganizations().length;
    return {
      id: "linear",
      label: "Linear",
      configured: !!this.managed && organizations > 0,
      checks: [
        { name: "Linear App configured", ok: !!this.managed, hint: "See Connections." },
        { name: "Organizations connected", ok: organizations > 0 },
      ],
      endpoints: [
        { label: "Webhook", path: "/linear/webhook" },
        { label: "OAuth callback", path: "/linear/callback" },
      ],
      activity: [],
    };
  }
  private managed?: Awaited<ReturnType<typeof createManagedLinearIntegration>>;
  constructor(
    private readonly dataDir: string,
    private readonly store: LinearStore,
  ) {}
  /** Execution-time access (tools, MCP); available once `http` has run. */
  get integration() {
    if (!this.managed) throw new Error("Linear provider not started");
    return this.managed;
  }
  work(host: ProviderHost): WorkIntegration {
    const organization = (work: Work) => work.integrationId.slice("linear:".length);
    const authorize = () => new ScopedCredentials().authorize("linear.read", host.execution());
    return {
      owns: (work) =>
        work.resource.provider === "linear" && work.integrationId.startsWith("linear:"),
      writeCredential: "linear.write",
      mcp: {
        instructions:
          "Linear: the official Linear MCP is already authenticated through the Overlord App for the source organization. Start by reading the source issue and its comments, resolve team/project from real provider data, inspect whether a write already succeeded before repeating it, and report the exact error if a tool fails. Attach confirmed PR URLs to the issue.",
        available: () => host.execution().allowedCredentials.includes("linear.read"),
        forward: (work, init) => {
          authorize();
          const readOnly =
            !host.execution().allowedCredentials.includes("linear.write") ||
            !host.execution().allowedActions.includes("linear.mcp");
          return this.integration.executionMcpRequest(organization(work), init, readOnly);
        },
      },
      sourceLink: async (work) => {
        if (work.resource.type !== "issue") return null;
        authorize();
        const client = await this.integration.executionClient(organization(work));
        const issue = await client.getIssue(work.resource.id);
        return { reference: issue.identifier, url: issue.url };
      },
    };
  }
  outbound(host: ProviderHost, integrations: OutboundIntegrations) {
    const publishers: [string, ExternalActionPublisher][] = [];
    for (const entry of integrations) {
      const integration = this.config.outbound.parse(entry);
      const client = () => {
        new ScopedCredentials().authorize("linear.write", host.execution());
        const token = host.secret(integration.tokenEnv);
        if (!token)
          throw new ExecutionFailure("policy_denied", "Linear outbound credential unavailable");
        return new LinearClient(token);
      };
      publishers.push([
        integration.id,
        new LinearCommentPublisher({
          findIssueComment: (id) => client().findIssueComment(id),
          createIssueCommentWithId: (id, issueId, body) =>
            client().createIssueCommentWithId(id, issueId, body),
        }),
      ]);
    }
    return publishers;
  }
  async http(host: ProviderHost) {
    const intake = createLinearIntake(host.work(), this.store, host.publishers, host.approvals);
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
