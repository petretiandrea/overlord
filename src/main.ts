import { mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { resolve, join } from "node:path";
import { loadProjects, Coordinator, WorkspaceRunner, Store } from "@overlord/core";
import { createOverlordServer } from "./server.js";
import { DevContainerEnvironment } from "@overlord/devcontainer";
import { CodexAgent, CodexChatGptCredentials } from "@overlord/codex";
import {
  createGitHubAuthIntegration,
  createGitHubPublisher,
  GitHubAppAuth,
} from "@overlord/github";
import { createManagedLinearIntegration, loadLinearMappings } from "@overlord/linear";
import { createSetupIntegration } from "./setup.js";

const configPath = resolve(process.env.OVERLORD_CONFIG ?? "projects.yaml");
const dataDir = resolve(process.env.OVERLORD_DATA_DIR ?? ".overlord");
process.env.GH_CONFIG_DIR = join(dataDir, "github");

await mkdir(dataDir, { recursive: true, mode: 0o700 });

const codexCredentials = new CodexChatGptCredentials(dataDir);
const githubAuth = new GitHubAppAuth(dataDir);
await githubAuth.load();
const databasePath = join(dataDir, "state.db");
const store = new Store(databasePath);
if (store.listProjects().length === 0 && process.env.OVERLORD_CONFIG && !existsSync(configPath))
  throw new Error(`Project import file missing: ${configPath}`);
if (store.listProjects().length === 0 && existsSync(configPath))
  for (const project of await loadProjects(configPath)) store.saveProject(project);
const projects = store.listProjects();
const coordinator = new Coordinator(
  projects,
  store,
  new WorkspaceRunner(
    join(dataDir, "workspaces"),
    new DevContainerEnvironment(join(dataDir, "workspaces"), codexCredentials),
    new CodexAgent(),
    githubAuth,
  ),
  createGitHubPublisher(githubAuth),
);

const linear = await createManagedLinearIntegration(
  coordinator,
  store,
  databasePath,
  dataDir,
  existsSync(resolve(process.env.LINEAR_CONFIG ?? "linear.yaml"))
    ? await loadLinearMappings(resolve(process.env.LINEAR_CONFIG ?? "linear.yaml"), projects)
    : [],
);
const extensions = [
  createSetupIntegration(dataDir),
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
