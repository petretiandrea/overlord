import { mkdir } from "node:fs/promises";
import { resolve, join } from "node:path";
import {
  ConversationCoordinator,
  Coordinator,
  ExecutionEnvironments,
  HostReadOnlyEnvironment,
  RepositoryResolver,
  WorkspaceRunner,
  Store,
  type AgentRunner,
} from "@overlord/core";
import { AcpAgent } from "@overlord/acp";
import { createOverlordServer } from "./server.js";
import { DevContainerEnvironment } from "@overlord/devcontainer";
import {
  CodexAgent,
  CodexChatGptCredentials,
  CodexConversationAgent,
  listCodexModels,
} from "@overlord/codex";
import { createGitHubAuthIntegration, GitHubAppAuth } from "@overlord/github";
import { createManagedLinearIntegration } from "@overlord/linear";
import { createSetupIntegration } from "./setup.js";
import { createAgentSettingsIntegration } from "./agent-settings.js";

const dataDir = resolve(process.env.OVERLORD_DATA_DIR ?? ".overlord");

await mkdir(dataDir, { recursive: true, mode: 0o700 });

const codexCredentials = new CodexChatGptCredentials(dataDir);
const githubAuth = new GitHubAppAuth(dataDir);
await githubAuth.load();
const databasePath = join(dataDir, "state.db");
const store = new Store(databasePath);
const projects = store.listProjects();
const environment = new DevContainerEnvironment(
  join(dataDir, "workspaces"),
  codexCredentials,
  githubAuth,
);
const codexAgent = new CodexAgent();
const acpAgent = new AcpAgent();
const agent: AgentRunner = {
  run: (session, spec, prompt, onEvent, signal, threadId, startPrompt) =>
    spec.type === "acp"
      ? acpAgent.run(session, spec, prompt, onEvent, signal, threadId, startPrompt)
      : codexAgent.run(session, spec, prompt, onEvent, signal, threadId, startPrompt),
};
const coordinator = new Coordinator(
  projects,
  store,
  new WorkspaceRunner(
    join(dataDir, "workspaces"),
    new ExecutionEnvironments(
      environment,
      new HostReadOnlyEnvironment(codexCredentials),
      (workspace) => store.runtimeProviderForWorkspacePath(workspace),
    ),
    agent,
    githubAuth,
  ),
);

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
const linear = await createManagedLinearIntegration(
  coordinator,
  store,
  databasePath,
  dataDir,
  repositoryResolver,
  () => listCodexModels(join(dataDir, "codex-home")),
  new ConversationCoordinator(
    store,
    new CodexConversationAgent(dataDir, codexCredentials, githubAuth),
  ),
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
  console.log(`Overlord listening on http://${host}:${port}`);
});

async function shutdown(): Promise<void> {
  await coordinator.stop();
  await close();
  store.close();
}

process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
