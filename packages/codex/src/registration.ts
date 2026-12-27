import { execFile } from "node:child_process";
import { mkdirSync } from "node:fs";
import { access } from "node:fs/promises";
import { join } from "node:path";
import type { RuntimeRegistration } from "@overlord/core/application";
import { CodexChatGptCredentials } from "./auth.js";
import { codexCommand } from "./command.js";
import { codexDescriptor } from "./descriptor.js";
import { listCodexModelCatalog } from "./models.js";
import { CodexRuntime } from "./runtime.js";

/** Whether the CLI reports a ChatGPT login in the controller's Codex home. */
function loggedIn(env: NodeJS.ProcessEnv): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const [bin, args] = codexCommand(["login", "status"]);
      execFile(bin, args, { env }, (error, stdout, stderr) =>
        resolve(!error && /Logged in using ChatGPT/i.test(stdout + stderr)),
      );
    } catch {
      resolve(false);
    }
  });
}

export const codexRuntime: RuntimeRegistration = {
  ...codexDescriptor,
  create({ dataDir }) {
    const home = join(dataDir, "codex-home");
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const env = { ...process.env, CODEX_HOME: home };
    const credentials = new CodexChatGptCredentials(dataDir);
    const loginRequired = async () => (await credentials.status()) === "login_required";
    return {
      login: {
        ready: async () =>
          !(await loginRequired()) &&
          (await access(join(home, "auth.json")).then(
            () => true,
            () => false,
          )),
        status: async () => {
          const required = await loginRequired();
          return { connected: !required && (await loggedIn(env)), loginRequired: required };
        },
        deviceCommand: () => {
          const [bin, args] = codexCommand(["login", "--device-auth"]);
          return { bin, args, env };
        },
      },
      models: () => listCodexModelCatalog(home),
      runtime: (host) =>
        new CodexRuntime(host.execute, (request) =>
          host.session(request, async () => ({
            authJson: await credentials.fresh(),
            writeBack: async (authJson: string) => {
              await credentials.writeBack(authJson);
            },
            authFailed: () => credentials.markLoginRequired(),
          })),
        ),
    };
  },
};
