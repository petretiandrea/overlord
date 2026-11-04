import { mkdir } from "node:fs/promises";
import { resolve, join, basename, dirname } from "node:path";
import {
  ConversationCoordinator,
  Coordinator,
  ExecutionEnvironments,
  HostReadOnlyEnvironment,
  RepositoryResolver,
  WorkspaceRunner,
  OpenHandsRunner,
  RoutedTaskRunner,
  WorkspaceRuntimes,
  Store,
  type AgentRunner,
  type ConversationAgent,
} from "@overlord/core";
import { AcpAgent } from "@overlord/acp";
import { createOverlordServer } from "./server.js";
import { DockerEnvironment } from "@overlord/docker";
import {
  CodexAgent,
  CodexChatGptCredentials,
  CodexConversationAgent,
  DockerConversationComputer,
  listCodexModelCatalog,
} from "@overlord/codex";
import { createGitHubAuthIntegration, GitHubAppAuth } from "@overlord/github";
import { createManagedLinearIntegration } from "@overlord/linear";
import { createSetupIntegration } from "./setup.js";
import { createAgentSettingsIntegration } from "./agent-settings.js";
import { verifyRuntimeWorker } from "./runtime-preflight.js";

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
);
environment.setLifecycleEvents((workspace, event) => {
  const id = basename(dirname(workspace));
  if (store.getWorkspace(id)?.path === workspace)
    store.addWorkspaceEvent(id, "environment.hook", JSON.stringify(event));
});
await environment.recoverInterruptedTeardowns();
const codexAgent = new CodexAgent();
const acpAgent = new AcpAgent();
const agent: AgentRunner = {
  run: (session, spec, prompt, onEvent, signal, threadId, startPrompt) =>
    spec.type === "acp"
      ? acpAgent.run(session, spec, prompt, onEvent, signal, threadId, startPrompt)
      : codexAgent.run(session, spec, prompt, onEvent, signal, threadId, startPrompt),
};
const runtimes = new WorkspaceRuntimes(
  new DockerConversationComputer(dataDir),
  new ExecutionEnvironments(
    environment,
    new HostReadOnlyEnvironment(codexCredentials),
    (workspace) => store.runtimeProviderForWorkspacePath(workspace),
  ),
);
await runtimes.recover();
store.recoverConversationRuntimes();
const workspaceRunner = new WorkspaceRunner(
  join(dataDir, "workspaces"),
  runtimes,
  agent,
  githubAuth,
);
const openhandsProjects = JSON.parse(process.env.OVERLORD_OPENHANDS_PROJECTS ?? "{}") as Record<
  string,
  { sourcePath: string; agentProfileId: string }
>;
const openhands = Object.keys(openhandsProjects).length
  ? new OpenHandsRunner(
      process.env.OVERLORD_OPENHANDS_URL ?? "",
      process.env.OVERLORD_OPENHANDS_API_KEY ?? "",
      openhandsProjects,
    )
  : null;
const runner = openhands ? new RoutedTaskRunner(workspaceRunner, openhands) : workspaceRunner;
const coordinator = new Coordinator(projects, store, runner);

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
const codexConversation = new CodexConversationAgent(dataDir, codexCredentials, runtimes);
const conversationAgent: ConversationAgent = openhands
  ? {
      runTurn: (request, onEvent) =>
        request.workspace?.startsWith("openhands:")
          ? openhands.runTurn(request, onEvent)
          : codexConversation.runTurn(request, onEvent),
    }
  : codexConversation;
const conversations = new ConversationCoordinator(store, conversationAgent, runner);
const linear = await createManagedLinearIntegration(
  coordinator,
  store,
  databasePath,
  dataDir,
  repositoryResolver,
  () => listCodexModelCatalog(join(dataDir, "codex-home")),
  conversations,
);
environment.setAgentTools(linear.agentTools);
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

async function shutdown(): Promise<void> {
  clearInterval(conversationCleanupTimer);
  await coordinator.stop();
  await close();
  store.close();
}

process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
