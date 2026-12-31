import { githubProvider, type GitHubAppAuth } from "@overlord/github";
import { LinearProvider, type LinearStore } from "@overlord/linear";
import type { Provider } from "@overlord/provider";
import { slackProvider } from "@overlord/slack";
import { scheduleProvider } from "./providers/schedules.js";
import { webhookProvider } from "./providers/webhook-source.js";

/** Every Provider this build ships, in registration order (ADR 0033). Adding a service is one line here. */
export function providerPlugins(deps: {
  githubAuth: GitHubAppAuth;
  dataDir: string;
  linearStore: LinearStore;
}): Provider[] {
  return [
    githubProvider(deps.githubAuth),
    new LinearProvider(deps.dataDir, deps.linearStore),
    slackProvider(),
    webhookProvider(),
    scheduleProvider(),
  ];
}
