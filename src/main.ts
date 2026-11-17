import { mkdir, readFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import {
  EnvironmentService,
  ExecutionScheduler,
  WorkRepositories,
  WorkReconciler,
  type AgentRunRequest,
  type AgentRuntime,
  type Command,
  type ExternalActionPublisher,
  type ExecutionBackend,
  type WorkspaceManager,
} from "@overlord/core/application";
import {
  ArchiveClosedWorkspaces,
  ExecutionFailure,
  ScopedCredentials,
} from "@overlord/core/domain";
import { DirectoryWorkspaces } from "@overlord/core/adapters/directory-workspaces";
import { UnifiedWorkService, unifiedWorkHttp } from "./unified-work.js";
import { createLinearIntake } from "./unified-linear.js";
import { KnowledgeInstructions, KnowledgeStore, knowledgeHttp } from "./knowledge.js";
import { GitHubIssueIntake, slackHttp } from "./channels.js";
import { githubWebhookHttp, PullRequestFollower } from "./pr-follow.js";
import { prepareBlueprintImages, prepareExecutionImages } from "./images.js";
import { routingHttp } from "./routing-http.js";
import { WorkspaceRegistry } from "@overlord/core/adapters/workspace-registry";
import { SshTransport, SshWorkspaces } from "@overlord/ssh";
import { FileBindingConfigurationStore } from "./orchestration-config-store.js";
import { SqliteExecutionRepository } from "@overlord/core/adapters/sqlite-executions";
import { SharedAgentCatalog } from "@overlord/core/adapters/shared-agents";
import { GitCheckouts } from "@overlord/core/adapters/git-checkouts";
import { repositoryTools } from "./repository-tools.js";
import { WorkTools } from "./work-tools.js";
import { RepositoryRecipes } from "./recipes.js";
import { PlanApproval } from "./approval.js";
import { AgentStore, run } from "@overlord/core";
import { createOverlordServer } from "./server.js";
import { DockerExecutionBackend } from "@overlord/docker";
import { ClaudeCodeRuntime } from "@overlord/claude";
import { CodexChatGptCredentials, CodexRuntime } from "@overlord/codex";
import {
  createGitHubAuthIntegration,
  GitHubAppAuth,
  GitHubAppApiError,
  type GitHubPermissions,
  GitHubPullRequestPublisher,
} from "@overlord/github";
import {
  createManagedLinearIntegration,
  LinearClient,
  LinearCommentPublisher,
  LinearExecutionPublisher,
  LinearStore,
} from "@overlord/linear";
import { createSetupIntegration } from "./setup.js";
import { createAgentSettingsIntegration } from "./agent-settings.js";
import { verifyRuntimeWorker } from "./runtime-preflight.js";
import { createOrchestrationIntegration } from "./orchestration.js";
import { orchestrationConfigSchema, type OrchestrationSettings } from "./orchestration-config.js";

const dataDir = resolve(process.env.OVERLORD_DATA_DIR ?? ".overlord");

await mkdir(dataDir, { recursive: true, mode: 0o700 });
const workerDocker = await verifyRuntimeWorker(dataDir);
const blueprintImages = new Map<string, string>();

const codexCredentials = new CodexChatGptCredentials(dataDir);
const knowledge = new KnowledgeStore(dataDir);
const githubAuth = new GitHubAppAuth(dataDir);
await githubAuth.load();
const databasePath = join(dataDir, "execution.db");
const store = new AgentStore(databasePath);
let orchestration: ReturnType<typeof createOrchestrationIntegration> | undefined;
let environmentRepository!: SqliteExecutionRepository;
let sharedAgents: SharedAgentCatalog | undefined;
let resources!: EnvironmentService;
let scheduler!: ExecutionScheduler;
let configuration!: FileBindingConfigurationStore;
let tools!: ReturnType<typeof repositoryTools>;
const publishers = new Map<string, ExternalActionPublisher>();
const linearStore = new LinearStore(join(dataDir, "state.db"));
let activeSettings!: OrchestrationSettings;
{
  const orchestrationPath = join(dataDir, "orchestration.json");
  await readFile(orchestrationPath, "utf8");
  sharedAgents = new SharedAgentCatalog(databasePath, store, orchestrationPath);
  const settings = orchestrationConfigSchema.parse({
    ...JSON.parse(await readFile(orchestrationPath, "utf8")),
    agents: sharedAgents.definitions(),
  });
  activeSettings = settings;
  configuration = new FileBindingConfigurationStore(orchestrationPath, settings, () =>
    sharedAgents!.definitions(),
  );
  {
    const executions = new SqliteExecutionRepository(databasePath);
    environmentRepository = executions;
    const workspaceRoot = join(dataDir, "v2-workspaces");
    const owner = createHash("sha256").update(dataDir).digest("hex");
    const backends = new Map<string, ExecutionBackend>([
      [
        "docker",
        new DockerExecutionBackend(owner, workspaceRoot, workerDocker, {
          allowNetworkEgress: settings.execution.enabled && settings.execution.allowNetworkEgress,
          // Blueprints change only at restart, like backends: images are built at startup.
          blueprint: (name) => {
            const blueprint = settings.execution.blueprints?.[name];
            const image = blueprintImages.get(name);
            return blueprint && image
              ? { image, env: blueprint.env, cache: blueprint.cache }
              : undefined;
          },
        }),
      ],
    ]);
    const workspaceProviders = new Map<string, WorkspaceManager>([
      ["directory", new DirectoryWorkspaces(workspaceRoot, join(dataDir, "v2-archives"))],
    ]);
    for (const remote of settings.sshBackends) {
      const identityFile = process.env[remote.identityFileEnv];
      const knownHostsFile = process.env[remote.knownHostsFileEnv];
      if (!identityFile || !knownHostsFile)
        throw new Error(`Missing SSH key/known_hosts paths for ${remote.id}`);
      // Persist endpoint identity: an alias must never redirect durable Work to another host.
      const registration = join(dataDir, `ssh-${remote.id}.json`);
      const identity = JSON.stringify({
        destination: remote.destination,
        port: remote.port,
        workspaceRoot: remote.workspaceRoot,
        dockerSocket: remote.dockerSocket,
      });
      const { writeFile } = await import("node:fs/promises");
      try {
        await writeFile(registration, identity, { flag: "wx", mode: 0o600 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        if ((await readFile(registration, "utf8")) !== identity)
          throw new Error(`SSH backend ${remote.id} endpoint changed; configure a new alias`);
      }
      const transport = new SshTransport({
        destination: remote.destination,
        port: remote.port,
        identityFile,
        knownHostsFile,
      });
      const remoteOwner = createHash("sha256").update(`${owner}:${remote.id}`).digest("hex");
      const workspaces = new SshWorkspaces(transport, remote.workspaceRoot, remoteOwner);
      workspaceProviders.set(remote.id, workspaces);
      backends.set(
        remote.id,
        new DockerExecutionBackend(
          remoteOwner,
          workspaces.root,
          transport.docker(remote.dockerSocket),
          {
            backendKey: remote.id,
            allowNetworkEgress: settings.execution.enabled && settings.execution.allowNetworkEgress,
            mountResolver: (workspace, signal) => workspaces.mountPath(workspace, signal),
          },
        ),
      );
    }
    resources = new EnvironmentService(
      environmentRepository,
      backends,
      new WorkspaceRegistry(workspaceProviders),
      randomUUID,
      (value) => createHash("sha256").update(value).digest("hex"),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      new ArchiveClosedWorkspaces(settings.workspaceRetention.archiveAfterMs),
    );
    const checkouts = new GitCheckouts(
      (executionId, command, signal) => {
        const execution = executions.getExecution(executionId);
        if (!execution) throw new ExecutionFailure("policy_denied", "Execution unavailable");
        return resources.execute(execution.workId, executionId, command, signal);
      },
      async (repository) => {
        new ScopedCredentials().authorize("repository.write", settings.execution);
        // Clone and publication checks only read the repository.
        return githubAuth.lease(repository, { permissions: { contents: "read" } });
      },
    );
    const repositories = new WorkRepositories(
      executions,
      resources,
      { list: () => githubAuth.listRepositories() },
      checkouts,
      (value) => createHash("sha256").update(value).digest("hex"),
    );
    const recipes = new RepositoryRecipes(executions, resources, () => activeSettings.execution);
    const approval = new PlanApproval(() => activeSettings.execution);
    tools = repositoryTools(
      executions,
      repositories,
      () => {
        const url = process.env.OVERLORD_EXECUTION_TOOLS_URL;
        if (!url)
          throw new ExecutionFailure(
            "policy_denied",
            "OVERLORD_EXECUTION_TOOLS_URL required for repository tools",
          );
        return url.replace(/\/$/, "");
      },
      new WorkTools(
        executions,
        resources,
        () => scheduler,
        async (work) => {
          new ScopedCredentials().authorize("linear.read", settings.execution);
          if (work.resource.provider !== "linear" || !work.integrationId.startsWith("linear:"))
            throw new ExecutionFailure("policy_denied", "Linear issue context required");
          return linear.executionClient(work.integrationId.slice("linear:".length));
        },
        recipes,
        approval,
        knowledge,
        (executionId, checkoutId, signal) =>
          repositories.confirmPublished(executionId, checkoutId, signal),
      ),
      {
        available: (work) =>
          work.resource.provider === "linear" &&
          work.integrationId.startsWith("linear:") &&
          activeSettings.execution.allowedCredentials.includes("linear.read"),
        forward: (work, init) => {
          new ScopedCredentials().authorize("linear.read", activeSettings.execution);
          const readOnly =
            !activeSettings.execution.allowedCredentials.includes("linear.write") ||
            !activeSettings.execution.allowedActions.includes("linear.mcp");
          return linear.executionMcpRequest(
            work.integrationId.slice("linear:".length),
            init,
            readOnly,
          );
        },
      },
      {
        available: () =>
          activeSettings.execution.allowedCredentials.includes("github.write") &&
          activeSettings.execution.allowedCredentials.includes("repository.write") &&
          activeSettings.execution.allowedActions.includes("github.cli"),
        issue: (repository) => {
          const github = activeSettings.execution.github;
          const name = repository.replace(/^https:\/\/github.com\//, "").replace(/\.git$/, "");
          const override = Object.entries(github?.repositories ?? {}).find(
            ([key]) => key.toLowerCase() === name.toLowerCase(),
          )?.[1];
          return githubAuth.lease(repository, {
            permissions: (override ??
              github?.permissions ?? {
                contents: "write",
                pull_requests: "write",
              }) as GitHubPermissions,
            fresh: true,
          });
        },
      },
      recipes,
      approval,
    );
    if (executions) {
      if (
        executions
          .listEnvironments()
          .some((record) =>
            executions
              .allocationsForEnvironment(record.instance.id)
              .some(
                (allocation) =>
                  ["active", "allocating"].includes(allocation.status) &&
                  !executions.getExecution(allocation.executionId),
              ),
          )
      )
        throw new Error("Release manual environment allocations before enabling execution");
      const credentials = new ScopedCredentials();
      const runOnBackend = (request: AgentRunRequest, command: Command, signal: AbortSignal) => {
        const backend = backends.get(request.environment.backend);
        if (!backend)
          throw new ExecutionFailure("unsupported_capability", "Execution backend not registered");
        return backend.exec(request.environment, command, signal);
      };
      const botIdentity = async () => {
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
      };
      const runtime = new CodexRuntime(runOnBackend, async (request) => {
        credentials.authorize("codex.login", settings.execution);
        const prepared = await codexCredentials.prepare();
        const authJson = await readFile(join(prepared.source, "auth.json"), "utf8");
        return {
          authJson,
          gitIdentity: await botIdentity(),
          tools: tools.issue(request.executionId),
        };
      });
      const claudeRuntime = new ClaudeCodeRuntime(runOnBackend, async (request) => {
        credentials.authorize("claude.login", settings.execution);
        // Operator-provided secret from the controller environment; never stored in config/DB.
        const env: Record<string, string> = {};
        for (const key of ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"])
          if (process.env[key]) env[key] = process.env[key]!;
        return {
          env: process.env.CLAUDE_CODE_OAUTH_TOKEN
            ? { CLAUDE_CODE_OAUTH_TOKEN: env.CLAUDE_CODE_OAUTH_TOKEN }
            : env,
          gitIdentity: await botIdentity(),
          tools: tools.issue(request.executionId),
        };
      });
      publishers.set(
        "github",
        new GitHubPullRequestPublisher(async (repository) => {
          credentials.authorize("github.write", settings.execution);
          const lease = await githubAuth.lease(repository, {
            permissions: { pull_requests: "write", contents: "read" },
          });
          if (!lease)
            throw new ExecutionFailure(
              "policy_denied",
              "Repository-scoped GitHub credential unavailable",
            );
          return lease.token;
        }),
      );
      for (const integration of settings.outboundIntegrations) {
        if (integration.provider === "linear") {
          const client = () => {
            credentials.authorize("linear.write", settings.execution);
            const token = process.env[integration.tokenEnv];
            if (!token)
              throw new ExecutionFailure("policy_denied", "Linear outbound credential unavailable");
            return new LinearClient(token);
          };
          publishers.set(
            integration.id,
            new LinearCommentPublisher({
              findIssueComment: (id) => client().findIssueComment(id),
              createIssueCommentWithId: (id, issueId, body) =>
                client().createIssueCommentWithId(id, issueId, body),
            }),
          );
        } else
          publishers.set(
            integration.id,
            new GitHubPullRequestPublisher(async (repository) => {
              credentials.authorize("github.write", settings.execution);
              const lease = await githubAuth.lease(repository);
              if (!lease)
                throw new ExecutionFailure(
                  "policy_denied",
                  "Repository-scoped GitHub credential unavailable",
                );
              return lease.token;
            }),
          );
      }
      scheduler = new ExecutionScheduler(
        executions,
        resources,
        new Map<string, AgentRuntime>([
          ["codex", runtime],
          ["claude", claudeRuntime],
        ]),
        publishers,
        new KnowledgeInstructions(
          sharedAgents!,
          knowledge,
          executions,
          () => activeSettings.execution,
        ),
        randomUUID,
        settings.execution,
      );
    }
  }
  orchestration = createOrchestrationIntegration(
    databasePath,
    settings,
    resources,
    settings.execution.enabled ? scheduler : undefined,
    environmentRepository,
    configuration,
    sharedAgents,
  );
}
const work = new UnifiedWorkService(environmentRepository, configuration, scheduler);
if (activeSettings.execution.enabled) {
  const docker =
    workerDocker ?? ((args: string[], signal: AbortSignal) => run("docker", args, { signal }));
  for (const [name, tag] of await prepareBlueprintImages(
    activeSettings.execution.blueprints ?? {},
    configuration.peek().environments,
    docker,
  ))
    blueprintImages.set(name, tag);
}
if (activeSettings.execution.enabled)
  await prepareExecutionImages(
    configuration.peek().environments,
    workerDocker ?? ((args: string[], signal: AbortSignal) => run("docker", args, { signal })),
  );
const intake = createLinearIntake(work, linearStore, publishers);
const linear = await createManagedLinearIntegration(join(dataDir, "state.db"), dataDir, intake);
for (const organizationId of linearStore.installedOrganizations()) {
  await intake.installed(organizationId);
  const id = "linear:" + organizationId;
  publishers.set(
    id,
    new LinearExecutionPublisher(organizationId, linearStore, () => {
      new ScopedCredentials().authorize("linear.write", activeSettings.execution);
      return linear.executionClient(organizationId);
    }),
  );
}
const { server, close } = createOverlordServer(
  store,
  { apiToken: process.env.OVERLORD_API_TOKEN ?? "" },
  [
    {
      protectedRouter: unifiedWorkHttp(
        work,
        resources,
        new WorkReconciler(environmentRepository, publishers),
      ),
      close: async () => {},
    },
    {
      protectedRouter: routingHttp(configuration, environmentRepository, scheduler),
      health: () => {
        const executions = environmentRepository.listExecutions();
        const count = (status: string) => executions.filter((e) => e.status === status).length;
        return {
          queued: count("queued"),
          provisioning: count("provisioning"),
          running: count("running"),
          unroutable: environmentRepository.listEvents().filter((e) => e.status === "unroutable")
            .length,
        };
      },
      close: async () => {},
    },
    orchestration!,
    tools,
    createSetupIntegration(dataDir),
    createAgentSettingsIntegration(dataDir),
    knowledgeHttp(knowledge),
    createGitHubAuthIntegration(githubAuth, async () =>
      (await githubAuth.listRepositories()).map((repo) => ({
        id: repo.fullName,
        repository: repo.cloneUrl,
      })),
    ),
    ...(process.env.GITHUB_WEBHOOK_SECRET
      ? [
          githubWebhookHttp(
            [
              new PullRequestFollower(
                environmentRepository,
                (id, prompt, key) => work.followUp(id, prompt, key),
                () => activeSettings.execution,
              ),
              new GitHubIssueIntake(
                (request) => work.create(request),
                () => activeSettings.execution,
              ),
            ],
            process.env.GITHUB_WEBHOOK_SECRET,
          ),
        ]
      : []),
    ...(process.env.SLACK_SIGNING_SECRET
      ? [
          slackHttp({
            signingSecret: process.env.SLACK_SIGNING_SECRET,
            botToken: process.env.SLACK_BOT_TOKEN,
            config: () => activeSettings.execution.channels?.slack,
            create: (request) => work.create(request),
          }),
        ]
      : []),
    linear,
  ],
);
await orchestration!.start();
const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? "127.0.0.1";
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid PORT");
server.listen(port, host, () =>
  console.log("Overlord single v2 engine listening on http://" + host + ":" + port),
);
async function shutdown() {
  await close();
  environmentRepository.close();
  sharedAgents?.close();
  linearStore.close();
  store.close();
}
process.once("SIGINT", () => void shutdown());
process.once("SIGTERM", () => void shutdown());
