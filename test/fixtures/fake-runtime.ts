/** A third agent runtime, as its package would ship it: a descriptor and its adapters. */
import {
  redactor,
  runtimeSettings,
  sessionEnvironment,
  type AgentRuntime,
  type RuntimeHost,
  type RuntimeRegistration,
} from "@overlord/core/application";
import type { RuntimeDescriptor } from "@overlord/core/domain";

const descriptor: RuntimeDescriptor = {
  id: "parrot",
  name: "Parrot",
  executable: "parrot",
  subscription: "Parrot subscription",
  settings: [{ key: "tone", label: "Tone", options: ["terse", "chatty"] }],
  loginConcurrency: 1,
  login: { kind: "token", steps: ["Ask the parrot for a token."] },
};

function parrot(host: RuntimeHost, token: () => string): AgentRuntime {
  const run: AgentRuntime["start"] = async (request, signal) => {
    const session = await host.session(request, async () => ({ token: token() }));
    const { tone = "terse" } = runtimeSettings(descriptor, request);
    const result = await host.execute(
      request,
      {
        executable: "parrot",
        args: [tone],
        cwd: "/workspace",
        environment: {
          PARROT_TOKEN: session.token,
          ...sessionEnvironment("/tmp/parrot", session),
        },
      },
      signal,
    );
    session.tools?.release();
    return { output: redactor(() => [session.token])(result.output), handle: null };
  };
  return {
    capabilities: () => ({
      nativeSessionResume: false,
      cancellation: false,
      resumeScope: "environment",
      requiresNetwork: true,
    }),
    start: run,
    resume: run,
    validateHandle: async () => false,
    cancel: async () => {},
  };
}

export const parrotRuntime: RuntimeRegistration = {
  ...descriptor,
  create() {
    let token = "";
    return {
      login: {
        ready: async () => token !== "",
        status: async () => ({ connected: token !== "" }),
        save: async (value) => {
          token = value;
        },
        clear: async () => {
          token = "";
        },
      },
      runtime: (host) => parrot(host, () => token),
    };
  },
};
