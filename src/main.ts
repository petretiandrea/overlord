import { access, mkdir, readFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import {
  EnvironmentService,
  ExecutionScheduler,
  createFailureLogger,
  WorkRepositories,
  WorkReconciler,
  type AgentRunRequest,
  type AgentRuntime,
  type Command,
  type ExternalActionPublisher,
  type EnvironmentImages,
  type ExecutionBackend,
  type WorkspaceManager,
} from "@overlord/core/application";
import {
  ArchiveClosedWorkspaces,
  ExecutionFailure,
  PROFILE_DEFAULTS,
  resolveMode,
  ScopedCredentials,
} from "@overlord/core/domain";
import { DirectoryWorkspaces } from "@overlord/core/adapters/directory-workspaces";
import { UnifiedWorkService, unifiedWorkHttp } from "./unified-work.js";
import { ProviderRegistry, type ProviderHost } from "./providers.js";
import {
  githubProvider,
  LinearProvider,
  scheduleProvider,
  slackProvider,
  webhookProvider,
} from "./builtin-providers.js";
import { KnowledgeInstructions, KnowledgeStore, knowledgeHttp } from "./knowledge.js";
import { prepareExecutionImages } from "./images.js";
import { BackendCatalog, backendEntry } from "./backend-catalog.js";
import { spawnCheckHttp } from "./spawn-check.js";
import { githubToolchainDetector } from "./toolchain.js";
import { routingHttp } from "./routing-http.js";
import { automationHttp } from "./automation-http.js";
import { WorkspaceRegistry } from "@overlord/core/adapters/workspace-registry";
import { SshTransport, SshWorkspaces } from "@overlord/ssh";
import { createKubernetes, parseKubernetesConfig } from "@overlord/kubernetes";
import { DatabaseConfigurationStore, liveExecutionKeys } from "./orchestration-config-store.js";
import { settingsHttp } from "./settings-http.js";
import { SqliteExecutionRepository } from "@overlord/core/adapters/sqlite-executions";
import { SqliteTaskRepository } from "@overlord/core/adapters/sqlite-tasks";
import { SqliteRequirementRepository } from "@overlord/core/adapters/sqlite-requirements";
import { SqliteApprovalRepository } from "@overlord/core/adapters/sqlite-approvals";
import { stepDecisionsHttp } from "./step-decisions.js";
import { SqliteProfileRepository } from "@overlord/core/adapters/sqlite-profiles";
import { profilesHttp } from "./profiles-http.js";
import { ensureGeneralTeam } from "./default-team.js";
import { SqliteRegistryRepository } from "@overlord/core/adapters/sqlite-registry";
import { registryHttp } from "./registry-http.js";
import { SharedAgentCatalog } from "@overlord/core/adapters/shared-agents";
import { GitCheckouts } from "@overlord/core/adapters/git-checkouts";
import { repositoryTools } from "./repository-tools.js";
import { WorkTools } from "./work-tools.js";
import { EnvironmentChecks } from "./checks.js";
import { stepMode } from "./approval.js";
import { repositoryPolicy } from "./repository-policy.js";
import { awaitingSteps, workPlanHttp, type PlanViewOptions } from "./work-plan-http.js";
import { approvalCommandHandler } from "./approval-commands.js";
import { planAgentProblem } from "./task-agents.js";
import { RegistryInstructions, registryPlaybooks, taskAgent } from "./registry-agents.js";
import { ApprovalReminders } from "./approval-reminders.js";
import { WorkStatusSync } from "./work-status-sync.js";
import { AgentStore, run } from "@overlord/core";
import { oidcFromEnv } from "./oidc.js";
import { createOverlordServer } from "./server.js";
import { DockerExecutionBackend } from "@overlord/docker";
import { ClaudeCodeRuntime } from "@overlord/claude";
import { CodexChatGptCredentials, CodexRuntime } from "@overlord/codex";
import { AgentLoginLease } from "@overlord/core/application";
import { createTaskExecution, liveProfilePolicies } from "./task-execution.js";
import { GitHubAppAuth, GitHubAppApiError, type GitHubPermissions } from "@overlord/github";
import { LinearStore } from "@overlord/linear";
import { createSetupIntegration } from "./setup.js";
import { ClaudeCredentials, claudeCredentialsHttp } from "./claude-credentials.js";
import { createAgentSettingsIntegration } from "./agent-settings.js";
import { probeSharedPaths, verifyRuntimeWorker } from "./runtime-preflight.js";
import { createOrchestrationIntegration } from "./orchestration.js";
import { orchestrationConfigSchema, type OrchestrationSettings } from "./orchestration-config.js";

const dataDir = resolve(process.env.OVERLORD_DATA_DIR ?? ".overlord");

await mkdir(dataDir, { recursive: true, mode: 0o700 });
const workerDocker = await verifyRuntimeWorker(dataDir);
const backendCatalog = new BackendCatalog();

const codexCredentials = new CodexChatGptCredentials(dataDir);
const codexLease = new AgentLoginLease("codex");
const claudeCredentials = new ClaudeCredentials(dataDir);
const knowledge = new KnowledgeStore(dataDir);
const githubAuth = new GitHubAppAuth(dataDir);
await githubAuth.load();
const databasePath = join(dataDir, "execution.db");
const store = new AgentStore(databasePath);
let orchestration: ReturnType<typeof createOrchestrationIntegration> | undefined;
let environmentRepository!: SqliteExecutionRepository;
let taskPlans!: SqliteTaskRepository;
let requirementStore!: SqliteRequirementRepository;
let approvalStore!: SqliteApprovalRepository;
let profileStore!: SqliteProfileRepository;
let registryStore!: SqliteRegistryRepository;
let sharedAgents: SharedAgentCatalog | undefined;
let resources!: EnvironmentService;
let scheduler!: ExecutionScheduler;
let configuration!: DatabaseConfigurationStore;
let tools!: ReturnType<typeof repositoryTools>;
const publishers = new Map<string, ExternalActionPublisher>();
const linearStore = new LinearStore(join(dataDir, "state.db"));
let activeSettings!: OrchestrationSettings;
const providers = new ProviderRegistry();
let linearProvider!: LinearProvider;
let providerHost!: ProviderHost;
{
  const orchestrationPath = join(dataDir, "orchestration.json");
  sharedAgents = new SharedAgentCatalog(databasePath, store, orchestrationPath);
  profileStore = new SqliteProfileRepository(databasePath);
  // The file only seeds the first start (ADR 0023): afterwards the saved settings are the truth.
  const seedFile = await readFile(orchestrationPath, "utf8").then(
    (text) => text,
    () => undefined,
  );
  configuration = DatabaseConfigurationStore.open(
    databasePath,
    seedFile === undefined
      ? undefined
      : orchestrationConfigSchema.parse({
          ...JSON.parse(seedFile),
          agents: sharedAgents.definitions(),
        }),
    () => sharedAgents!.definitions(),
    () => ({ profiles: profileStore.listProfiles(), intakeRules: profileStore.listRules() }),
  );
  const settings = configuration.startup();
  activeSettings = settings;
  ensureGeneralTeam(profileStore, settings.environments);
  sharedAgents.profiles = () => profileStore.listProfiles();
  {
    const executions = new SqliteExecutionRepository(databasePath);
    taskPlans = new SqliteTaskRepository(databasePath);
    approvalStore = new SqliteApprovalRepository(databasePath);
    registryStore = new SqliteRegistryRepository(databasePath);
    requirementStore = new SqliteRequirementRepository(
      databasePath,
      () => "req-" + randomUUID().slice(0, 8),
    );
    environmentRepository = executions;
    linearProvider = new LinearProvider(dataDir, linearStore, settings.outboundIntegrations);
    providers
      .register(githubProvider(githubAuth, settings.outboundIntegrations))
      .register(linearProvider)
      .register(slackProvider())
      .register(webhookProvider())
      .register(scheduleProvider());
    // Who may start Work and from where changes live: the same objects the components hold.
    configuration.onChange = (next) => {
      for (const key of liveExecutionKeys)
        (settings.execution as Record<string, unknown>)[key] = next.execution[key];
    };
    providerHost = {
      execution: () => activeSettings.execution,
      createWork: (request) => work.create(request),
      followUp: (id, prompt, key) => work.followUp(id, prompt, key),
      work: () => work,
      repository: executions,
      plans: taskPlans,
      maxCorrections: (work) => liveProfilePolicies(profileStore, work)?.maxFeedbackCorrections,
      approvals: approvalCommandHandler({
        findWork: (integrationId, resource) =>
          environmentRepository.findWork(integrationId, resource) ?? undefined,
        approvers: (entry) => liveProfilePolicies(profileStore, entry)?.approvers ?? [],
        awaiting: (entry) => awaitingSteps(planView(), entry),
        record: (event) => approvalStore.record(event),
        followUp: (id, prompt, key) => work.followUp(id, prompt, key),
      }),
      secret: (name) => process.env[name],
      publishers,
    };
    const workspaceRoot = join(dataDir, "v2-workspaces");
    const owner = createHash("sha256").update(dataDir).digest("hex");
    const localDocker = new DockerExecutionBackend(owner, workspaceRoot, workerDocker, {
      allowNetworkEgress: settings.execution.enabled && settings.execution.allowNetworkEgress,
      sharedPathProbe: workerDocker
        ? (signal) => probeSharedPaths(dataDir, workerDocker, signal)
        : undefined,
      // Execution may be enabled after startup, so the startup prebuild cannot be relied on.
      prepareBase: (blueprint) =>
        prepareExecutionImages(
          [{ backend: "docker", blueprint }],
          workerDocker ?? ((args: string[], s: AbortSignal) => run("docker", args, { signal: s })),
        ),
    });
    const backends = new Map<string, ExecutionBackend>([["docker", localDocker]]);
    // Image ports registered per backend key beside the backend (ADR 0007, point 2).
    const backendImages = new Map<string, EnvironmentImages>([
      [
        "docker",
        {
          check: (blueprint, tools, signal) => localDocker.checkImage(blueprint, tools, signal),
          prepare: async (blueprint, signal, options) => {
            // The bundled base image is built by the controller's own Docker.
            await prepareExecutionImages(
              [{ backend: "docker", blueprint }],
              workerDocker ??
                ((args: string[], s: AbortSignal) => run("docker", args, { signal: s })),
            );
            await localDocker.prepareImage(blueprint, signal, options);
          },
        },
      ],
    ]);
    // Backend key → workspace provider key, declared where each backend is registered.
    const backendWorkspaces = new Map<string, string>([["docker", "directory"]]);
    // Backends that cannot install toolchains swap the agent image for its variant instead.
    const backendToolchainVariants = new Map<string, { agentImage: string }>();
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
      backendWorkspaces.set(remote.id, remote.id);
      const remoteDocker = new DockerExecutionBackend(
        remoteOwner,
        workspaces.root,
        transport.docker(remote.dockerSocket),
        {
          backendKey: remote.id,
          allowNetworkEgress: settings.execution.enabled && settings.execution.allowNetworkEgress,
          mountResolver: (workspace, signal) => workspaces.mountPath(workspace, signal),
        },
      );
      backends.set(remote.id, remoteDocker);
      backendImages.set(remote.id, {
        check: (blueprint, tools, signal) => remoteDocker.checkImage(blueprint, tools, signal),
        prepare: (blueprint, signal, options) =>
          remoteDocker.prepareImage(blueprint, signal, options),
      });
    }
    // Kubernetes is opt-in: it exists only with a valid kubernetes.json, read at every start (ADR 0014).
    const kubernetesConfig = await readFile(join(dataDir, "kubernetes.json"), "utf8").then(
      (text) => parseKubernetesConfig(JSON.parse(text)),
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      },
    );
    if (kubernetesConfig) {
      const kubernetes = createKubernetes(kubernetesConfig, { owner });
      backends.set(kubernetes.key, kubernetes.backend);
      workspaceProviders.set(kubernetes.workspaceProvider, kubernetes.workspaces);
      backendWorkspaces.set(kubernetes.key, kubernetes.workspaceProvider);
      backendImages.set(kubernetes.key, kubernetes.images);
      if (kubernetes.toolchainVariants)
        backendToolchainVariants.set(kubernetes.key, kubernetes.toolchainVariants);
    }
    // Each backend declares at registration which workspace provider it works with.
    for (const [key, backend] of backends)
      backendCatalog.register(
        backendEntry(key, backend, {
          workspaceProvider: backendWorkspaces.get(key) ?? key,
          images: backendImages.get(key),
          toolchainVariants: backendToolchainVariants.get(key),
        }),
      );
    // Problems found at startup are logged and shown in "Environment check"; they never stop the controller.
    void backendCatalog
      .runPreflights(AbortSignal.timeout(300_000), (line) => console.warn(line))
      .catch((error) => console.error("Backend preflight failed:", error));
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
      new ArchiveClosedWorkspaces(
        settings.workspaceRetention.archiveAfterMs,
        settings.workspaceRetention.releaseAfterMs,
      ),
      // A backend is in use when an environment is configured on it, or while it still holds live compute.
      (backend) =>
        settings.environments.some((environment) => environment.backend === backend) ||
        environmentRepository
          .listEnvironments()
          .some(
            (record) =>
              record.instance.backend === backend && record.instance.state !== "terminated",
          ),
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
    const policy = repositoryPolicy({ profiles: profileStore, approvals: approvalStore });
    const repositories = new WorkRepositories(
      executions,
      resources,
      { list: () => githubAuth.listRepositories() },
      checkouts,
      (value) => createHash("sha256").update(value).digest("hex"),
      (work, repository) => policy.checkoutRefused(work, repository),
    );
    const checks = new EnvironmentChecks(
      executions,
      resources,
      (work) => liveProfilePolicies(profileStore, work)?.requireVerification ?? false,
    );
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
          return linearProvider.integration.executionClient(
            work.integrationId.slice("linear:".length),
          );
        },
        checks,
        policy.publishBlocked,
        knowledge,
        (executionId, checkoutId, signal) =>
          repositories.confirmPublished(executionId, checkoutId, signal),
        taskPlans,
        requirementStore,
        (operations, work) =>
          planAgentProblem(operations, work, registryStore, (entry) =>
            profileStore.getProfile(entry.route.profileId),
          ),
        policy.prBlocked,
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
          return linearProvider.integration.executionMcpRequest(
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
      checks,
      policy.publishBlocked,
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
        return {
          authJson: await codexCredentials.fresh(),
          writeBack: async (authJson) => {
            await codexCredentials.writeBack(authJson);
          },
          authFailed: () => codexCredentials.markLoginRequired(),
          gitIdentity: await botIdentity(),
          tools: tools.issue(request.executionId),
        };
      });
      const claudeRuntime = new ClaudeCodeRuntime(runOnBackend, async (request) => {
        credentials.authorize("claude.login", settings.execution);
        // Credential saved from the console (0600 file) or, as fallback, the controller environment.
        return {
          env: await claudeCredentials.env(),
          gitIdentity: await botIdentity(),
          tools: tools.issue(request.executionId),
        };
      });
      await providers.registerPublishers(providerHost);
      scheduler = new ExecutionScheduler(
        executions,
        resources,
        new Map<string, AgentRuntime>([
          ["codex", runtime],
          ["claude", claudeRuntime],
        ]),
        publishers,
        new KnowledgeInstructions(
          new RegistryInstructions(sharedAgents!, registryStore),
          knowledge,
          executions,
          () => activeSettings.execution,
          () => registryPlaybooks(registryStore),
        ),
        randomUUID,
        settings.execution,
        undefined,
        undefined,
        [codexLease],
        createTaskExecution({
          plans: taskPlans,
          requirements: (workId) => requirementStore.list(workId),
          goal: (workId) => executions.listInputs(workId)[0]?.input ?? "",
          workspace: (workId) => resources.workspace(workId),
          checkouts,
          // The Profile's current version, so a step's mode and the parallelism change on a running Work.
          planMode: (work) =>
            resolveMode("plan", liveProfilePolicies(profileStore, work)?.autonomy ?? {}),
          parallelism: (work) => liveProfilePolicies(profileStore, work)?.maxParallelTasks,
          budget: (work) => liveProfilePolicies(profileStore, work)?.budget,
          agent: taskAgent(registryStore, (work) => profileStore.getProfile(work.route.profileId)),
          planDecision: (workId, revision) =>
            approvalStore.find(workId, "plan", undefined, revision),
          requirementsMode: (work) =>
            stepMode("requirements", liveProfilePolicies(profileStore, work)?.autonomy),
          requirementsDecision: (workId, revision) =>
            approvalStore.find(workId, "requirements", undefined, revision),
        }),
        // Controller secrets taken from the environment are removed from the logged causes by value.
        createFailureLogger(
          Object.entries(process.env).flatMap(([name, value]) =>
            /TOKEN|SECRET|PASSWORD|API_KEY|PRIVATE_KEY/.test(name) && value && value.length >= 8
              ? [value]
              : [],
          ),
        ),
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
const work = new UnifiedWorkService(
  environmentRepository,
  configuration,
  scheduler,
  githubToolchainDetector((repository) =>
    githubAuth.lease(repository, { permissions: { contents: "read" } }),
  ),
  backendCatalog,
);
if (activeSettings.execution.enabled) {
  const environments = configuration.peek().environments;
  // Prebuild (and refresh stale) environment images so the first Work does not wait for a build.
  for (const environment of environments) {
    const images = backendCatalog.imagesOf(environment.backend);
    if (images && environment.blueprint)
      // A failed prebuild must not keep the controller down: the first Work retries the build and
      // "Environment check" reports the missing image.
      await images
        .prepare(environment.blueprint, AbortSignal.timeout(3_600_000), { refresh: true })
        .catch((error) => console.error(`Image prebuild failed for ${environment.id}:`, error));
  }
}
const providerRoutes = await providers.httpExtensions(providerHost);
const executionPort = process.env.OVERLORD_EXECUTION_PORT
  ? Number(process.env.OVERLORD_EXECUTION_PORT)
  : undefined;
if (
  executionPort !== undefined &&
  (!Number.isInteger(executionPort) || executionPort < 1 || executionPort > 65535)
)
  throw new Error("Invalid OVERLORD_EXECUTION_PORT");
const oidc = oidcFromEnv(process.env);
const { server, executionServer, close } = createOverlordServer(
  store,
  {
    apiToken: process.env.OVERLORD_API_TOKEN ?? "",
    ...(oidc ? { oidc } : {}),
    ...(executionPort === undefined ? {} : { executionPort }),
  },
  [
    {
      protectedRouter: unifiedWorkHttp(
        work,
        resources,
        new WorkReconciler(environmentRepository, publishers),
      ),
      close: async () => {},
    },
    { protectedRouter: stepDecisionsHttp(work, approvalStore), close: async () => {} },
    {
      protectedRouter: workPlanHttp(planView()),
      close: async () => {},
    },
    { protectedRouter: profilesHttp(profileStore), close: async () => {} },
    { protectedRouter: registryHttp(registryStore), close: async () => {} },
    {
      protectedRouter: routingHttp(configuration, environmentRepository, scheduler, backendCatalog),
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
    createSetupIntegration(dataDir, async () => {
      if ((await codexCredentials.status()) === "login_required")
        return { state: "login_required", workId: null };
      const { state, heldBy } = codexLease.status();
      return {
        state,
        workId: heldBy ? (environmentRepository.getExecution(heldBy)?.workId ?? null) : null,
      };
    }),
    claudeCredentialsHttp(claudeCredentials),
    spawnCheckHttp({
      backends: backendCatalog,
      environment: (id) =>
        configuration.peek().environments.find((entry) => entry.id === id) ?? null,
      agents: () =>
        store.listAgents().map((agent) => ({
          id: agent.id,
          name: agent.name,
          enabled: agent.enabled,
          provider: agent.agentSelection?.provider === "claude" ? "claude" : "codex",
        })),
      execution: () => configuration.peek().execution,
      claudeConfigured: async () => (await claudeCredentials.status()).configured,
      codexLoggedIn: async () =>
        (await codexCredentials.status()) === "active" &&
        (await access(join(dataDir, "codex-home", "auth.json")).then(
          () => true,
          () => false,
        )),
      githubConfigured: () => githubAuth.status().configured,
    }),
    createAgentSettingsIntegration(dataDir),
    knowledgeHttp(knowledge),
    {
      ...automationHttp(configuration, () => providers.statuses(providerHost)),
    },
    settingsHttp(configuration, {
      busy: () =>
        scheduler.activeJobs() +
        environmentRepository
          .listExecutions()
          .filter((entry) => ["queued", "provisioning", "running"].includes(entry.status)).length,
      restart: () => process.exit(0),
    }),
    ...providerRoutes,
  ],
);
const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? "127.0.0.1";
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid PORT");
server.listen(port, host, () =>
  console.log("Overlord single v2 engine listening on http://" + host + ":" + port),
);
if (executionServer && executionPort !== undefined)
  // Same host as the main listener unless overridden: in a cluster agents reach it via the Service.
  executionServer.listen(executionPort, process.env.OVERLORD_EXECUTION_HOST ?? host, () =>
    console.log("Overlord execution endpoint listening on port " + executionPort),
  );
// The engine starts after the listeners are up: reconciling environments and the first scheduling pass can take
// minutes on a cluster, and /health has to answer meanwhile or the startup probe restarts the Pod.
await orchestration!.start();
const stopProviders = providers.start(providerHost);
/** What the owner is asked about a Work: the plan and requirements, with the modes and decisions in force. */
function planView(): PlanViewOptions {
  return {
    work: (id) => environmentRepository.getWork(id) ?? undefined,
    works: () => environmentRepository.listWorks(),
    plan: (workId) => taskPlans.getPlan(workId),
    requirements: (workId) => requirementStore.list(workId),
    planMode: (entry) => stepMode("plan", liveProfilePolicies(profileStore, entry)?.autonomy),
    planDecision: (workId, revision) => approvalStore.find(workId, "plan", undefined, revision),
    requirementsMode: (entry) =>
      stepMode("requirements", liveProfilePolicies(profileStore, entry)?.autonomy),
    requirementsDecision: (workId, revision) =>
      approvalStore.find(workId, "requirements", undefined, revision),
    publishMode: (entry) =>
      repositoryPolicy({ profiles: profileStore, approvals: approvalStore }).publishMode(
        entry,
        (resources?.workspace(entry.id)?.repositories ?? []).map((item) => item.fullName),
      ),
    publishDecision: (workId) => approvalStore.find(workId, "publish"),
    retryTask: (workId, taskId) => scheduler.retryTask(workId, taskId),
    updateRequirement: (workId, id, update) => {
      const now = new Date().toISOString();
      const list = requirementStore.update(workId, id, update, "owner", now);
      // Like the agent's own change: the Tasks that serve it are flagged, nothing is blocked.
      taskPlans.flagForRequirement(workId, id, now);
      return list;
    },
  };
}

const reminders = new ApprovalReminders({
  openWorks: () =>
    environmentRepository
      .listWorks()
      .filter((entry) => ["open", "in_progress", "waiting"].includes(entry.status)),
  plan: (workId) => taskPlans.getPlan(workId),
  planMode: (entry) => stepMode("plan", liveProfilePolicies(profileStore, entry)?.autonomy),
  planDecision: (workId, revision) => approvalStore.find(workId, "plan", undefined, revision),
  afterMs: (entry) =>
    liveProfilePolicies(profileStore, entry)?.reminderAfterMs ?? PROFILE_DEFAULTS.reminderAfterMs,
  state: {
    get: (workId, revision) => approvalStore.reminderState(workId, "plan", revision),
    save: (workId, revision, state) =>
      approvalStore.saveReminderState(workId, "plan", revision, state),
  },
  remind: async (entry, body, key) => {
    const publisher = publishers.get(entry.integrationId);
    if (!publisher?.supports("resource.comment"))
      throw new Error("No publisher can comment on this Work");
    await publisher.publish(
      {
        id: key,
        integrationId: entry.integrationId,
        workId: entry.id,
        executionId: environmentRepository.listExecutions(entry.id).at(-1)?.id ?? "",
        kind: "resource.comment",
        target: {
          provider: entry.resource.provider,
          type: entry.resource.type,
          id: entry.resource.id,
        },
        idempotencyKey: key,
        attributes: { body },
      },
      AbortSignal.timeout(30000),
    );
  },
});
const reminderTimer = setInterval(() => void reminders.tick().catch(() => {}), 10 * 60 * 1000);
reminderTimer.unref();

// What a tracker shows on the Work's conversation: the plan, the question when a step needs the owner, a sign of life.
const statusSync = new WorkStatusSync({
  openWorks: () =>
    environmentRepository
      .listWorks()
      .filter((entry) => ["open", "in_progress", "waiting"].includes(entry.status)),
  plan: (workId) => taskPlans.getPlan(workId),
  awaiting: (entry) => awaitingSteps(planView(), entry),
  executions: (workId) => environmentRepository.listExecutions(workId),
  publisher: (integrationId) => publishers.get(integrationId),
  enabled: () => activeSettings.execution.allowedCredentials.includes("linear.write"),
});
const statusTimer = setInterval(() => void statusSync.tick().catch(() => {}), 15 * 1000);
statusTimer.unref();

async function shutdown() {
  clearInterval(reminderTimer);
  clearInterval(statusTimer);
  stopProviders();
  await close();
  environmentRepository.close();
  taskPlans.close();
  requirementStore.close();
  approvalStore.close();
  profileStore.close();
  registryStore.close();
  sharedAgents?.close();
  linearStore.close();
  store.close();
}
process.once("SIGINT", () => void shutdown());
process.once("SIGTERM", () => void shutdown());
