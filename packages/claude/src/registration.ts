import type { RuntimeRegistration } from "@overlord/core/application";
import { ClaudeCredentials } from "./credentials.js";
import { claudeDescriptor } from "./descriptor.js";
import { ClaudeCodeRuntime } from "./runtime.js";

export const claudeRuntime: RuntimeRegistration = {
  ...claudeDescriptor,
  create({ dataDir }) {
    const credentials = new ClaudeCredentials(dataDir);
    return {
      login: {
        ready: async () => (await credentials.status()).configured,
        status: async () => {
          const { configured, source, remedy } = await credentials.status();
          return {
            connected: configured,
            ...(source && {
              detail:
                source === "stored"
                  ? "Token saved from this page"
                  : "Token from the server environment",
            }),
            ...(remedy && { remedy }),
          };
        },
        save: (value) => credentials.save("oauth", value),
        clear: () => credentials.clear(),
      },
      runtime: (host) =>
        new ClaudeCodeRuntime(host.execute, (request) =>
          // Saved from the console (0600 file) or, as fallback, the controller environment.
          host.session(request, async () => ({ env: await credentials.env() })),
        ),
    };
  },
};
