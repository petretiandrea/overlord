import { mkdir } from "node:fs/promises";
import { resolve, join, basename, dirname } from "node:path";
import {
  ConversationCoordinator,
  Coordinator,
  ExecutionEnvironments,
  RepositoryResolver,
  WorkspaceRunner,
  WorkspaceRuntimes,
  Store,
  type SessionCapabilityProvider,
  type AgentRunner,
} from "@overlord/core";
import { AcpAgent } from "@overlord/acp";
import { createOverlordServer } from "./server.js";
import { DockerBaseRuntime, DockerEnvironment } from "@overlord/docker";
import {
  CodexChatGptCredentials,
  CodexAgent,
  HostReadOnlyEnvironment,
  codexBaseRuntime,
  codexProjectRuntime,
  listCodexModelCatalog,
} from "@overlord/codex";
import { createGitHubAuthIntegration, GitHubAppAuth } from "@overlord/github";
import { createManagedLinearIntegration } from "@overlord/linear";
import { createSetupIntegration } from "./setup.js";
import { createAgentSettingsIntegration } from "./agent-settings.js";
import { verifyRuntimeWorker } from "./runtime-preflight.js";
import { RuntimeAgentTools } from "./runtime-agent-tools.js";

const dataDir = resolve(process.env.OVERLORD_DATA_DIR ?? ".overlord");

await mkdir(dataDir, { recursive: true, mode: 0o700 });
await verifyRuntimeWorker(dataDir);

const codexCredentials = new CodexChatGptCredentials(dataDir);
const githubAuth = new GitHubAppAuth(dataDir);
await githubAuth.load();
const databasePath = join(dataDir, "state.db");
const store = new Store(databasePath);
const projects = store.listProjects();
const environment = new DockerEnvironment(
  join(dataDir, "workspaces"),
  codexCredentials,
  githubAuth,
  30_000,
  codexProjectRuntime,
);
environment.setLifecycleEvents((workspace, event) => {
  const id = basename(dirname(workspace));
  if (store.getWorkspace(id)?.path === workspace)
    store.addWorkspaceEvent(id, "environment.hook", JSON.stringify(event));
});
await environment.recoverInterruptedTeardowns();
const runtimes = new WorkspaceRuntimes(
  new DockerBaseRuntime(dataDir, codexBaseRuntime, githubAuth),
  new ExecutionEnvironments(
    environment,
    new HostReadOnlyEnvironment(codexCredentials),
    (workspace) => store.runtimeProviderForWorkspacePath(workspace),
  ),
);
await runtimes.recover();
store.recoverConversationRuntimes();
const runtimeTools = new RuntimeAgentTools(
  githubAuth,
  dataDir,
  3101,
  (workspace, repository, checkoutPath, branch) =>
    store.attachWorkspaceRepository(
      basename(dirname(workspace)),
      repository,
      checkoutPath,
      branch,
      "attached",
    ),
);
await runtimeTools.recoverLeases();
const sourceTools: {
  current?: Awaited<ReturnType<typeof createManagedLinearIntegration>>["agentTools"];
} = {};
const sourceCapabilities: SessionCapabilityProvider = {
  open: async ({ source, taskId, runId }) => {
    const origin =
      source ??
      (taskId
        ? (() => {
            const task = store.getTask(taskId);
            return task?.sourceId ? { type: task.sourceType, id: task.sourceId } : undefined;
          })()
        : undefined);
    return origin?.type === "linear" && sourceTools.current
      ? sourceTools.current.openSession(origin.id, runId)
      : undefined;
  },
};
const codexAgent = new CodexAgent(
  dataDir,
  codexCredentials,
  runtimes,
  runtimeTools,
  sourceCapabilities,
);
const acpAgent = new AcpAgent();
const agent: AgentRunner = {
  run: (session, spec, prompt, onEvent, signal, threadId, startPrompt, runId) =>
    spec.type === "acp"
      ? acpAgent.run(session, spec, prompt, onEvent, signal, threadId, startPrompt)
      : codexAgent.run(session, spec, prompt, onEvent, signal, threadId, startPrompt, runId),
};
const workspaceRunner = new WorkspaceRunner(
  join(dataDir, "workspaces"),
  runtimes,
  agent,
  githubAuth,
);
const coordinator = new Coordinator(projects, store, workspaceRunner);

const repositoryResolver = new RepositoryResolver(
  {
    listProjects: () => coordinator.listProjects(),
    registerProject: (project) => {
      store.saveProject(project);
      coordinator.upsertProject(project);
    },
  },
  githubAuth,
);
const conversations = new ConversationCoordinator(store, codexAgent, workspaceRunner);
const linear = await createManagedLinearIntegration(
  coordinator,
  store,
  databasePath,
  dataDir,
  repositoryResolver,
  () => listCodexModelCatalog(join(dataDir, "codex-home")),
  conversations,
  3102,
);
sourceTools.current = linear.agentTools;
await linear.agentTools.recoverLeases();
environment.setAgentTools(sourceCapabilities);
const extensions = [
  createSetupIntegration(dataDir),
  createAgentSettingsIntegration(dataDir),
  createGitHubAuthIntegration(githubAuth, () => coordinator.listProjects()),
  linear,
];

const { server, close } = createOverlordServer(
  coordinator,
  store,
  { apiToken: process.env.OVERLORD_API_TOKEN ?? "" },
  extensions,
);
const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? "127.0.0.1";

if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid PORT");

server.listen(port, host, () => {
  coordinator.start();
  void conversations.cleanupExpired();
  console.log(`Overlord listening on http://${host}:${port}`);
});
const conversationCleanupTimer = setInterval(() => void conversations.cleanupExpired(), 60_000);
conversationCleanupTimer.unref();
const baseIdleTimer = setInterval(
  () =>
    void runtimes
      .suspendIdle(15 * 60_000)
      .then((ids) => ids.forEach((id) => store.suspendBaseRuntime(id)))
      .catch((error) => console.error("Base runtime idle stop failed", error)),
  60_000,
);
baseIdleTimer.unref();

async function shutdown(): Promise<void> {
  clearInterval(conversationCleanupTimer);
  clearInterval(baseIdleTimer);
  await coordinator.stop();
  await close();
  await runtimeTools.close();
  store.close();
}

process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
