import { mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { resolve, join } from "node:path";
import { loadProjects } from "./config.js";
import { Coordinator } from "./coordinator.js";
import { WorkspaceRunner } from "./runner.js";
import { createOverlordServer } from "./server.js";
import { Store } from "./store.js";
import { DevContainerEnvironment } from "./integrations/devcontainer/runtime.js";
import { CodexChatGptCredentials } from "./integrations/codex/auth.js";
import { loadLinearMappings } from "./integrations/linear/config.js";
import { createLinearIntegration } from "./integrations/linear/http.js";
import { createSetupIntegration } from "./setup.js";

const configPath = resolve(process.env.OVERLORD_CONFIG ?? "projects.yaml");
const dataDir = resolve(process.env.OVERLORD_DATA_DIR ?? ".overlord");
process.env.GH_CONFIG_DIR = join(dataDir, "github");

await mkdir(dataDir, { recursive: true, mode: 0o700 });

const codexCredentials = new CodexChatGptCredentials(dataDir);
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
  ),
);

const extensions = [
  createSetupIntegration(dataDir),
  ...(process.env.LINEAR_WEBHOOK_SECRET
    ? [
        createLinearIntegration(
          coordinator,
          store,
          databasePath,
          existsSync(resolve(process.env.LINEAR_CONFIG ?? "linear.yaml"))
            ? await loadLinearMappings(
                resolve(process.env.LINEAR_CONFIG ?? "linear.yaml"),
                projects,
              )
            : [],
          {
            webhookSecret: process.env.LINEAR_WEBHOOK_SECRET,
            accessToken: process.env.LINEAR_ACCESS_TOKEN,
            clientId: process.env.LINEAR_CLIENT_ID,
            clientSecret: process.env.LINEAR_CLIENT_SECRET,
            redirectUri: process.env.LINEAR_REDIRECT_URI,
          },
        ),
      ]
    : []),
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
