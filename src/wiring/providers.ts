import type { ExternalActionPublisher } from "@overlord/core/application";
import { approvalCommandHandler } from "../approval/commands.js";
import { stepMode } from "@overlord/core/domain";
import type { ProviderHost } from "@overlord/provider";
import type { ProviderRegistry } from "../providers/registry.js";
import { liveProfilePolicies } from "../work/task-execution.js";
import type { UnifiedWorkService } from "../work/service.js";
import type { WorkCommands } from "../work/commands.js";
import { awaitingSteps } from "@overlord/core/application";
import type { PlanViewOptions } from "../http/work-plan.js";
import type { Settings } from "./settings.js";
import type { Storage } from "./storage.js";

/** What the controller offers to the services it is connected to. */
export function createProviderHost(options: {
  storage: Storage;
  settings: Settings;
  planView: PlanViewOptions;
  publishers: Map<string, ExternalActionPublisher>;
  /** Built after the providers, so it is asked for at each use. */
  work: () => UnifiedWorkService;
  commands: () => WorkCommands;
}): ProviderHost {
  const { storage, settings, planView, publishers, work, commands } = options;
  const { stores, profiles, approvals, plans } = storage;
  const followUp = (id: string, prompt: string, key: string) =>
    commands().followUp(id, prompt, key);
  return {
    execution: settings.execution,
    ingest: (event) => work().ingest(event, event.input),
    followUp,
    signal: (id, event, alongside) => work().signal(id, event, alongside),
    work,
    stores,
    plans,
    maxCorrections: (entry) => liveProfilePolicies(profiles, entry)?.maxFeedbackCorrections,
    feedbackMode: (entry) => stepMode("feedback", liveProfilePolicies(profiles, entry)?.autonomy),
    approvals: approvalCommandHandler({
      findWork: (integrationId, resource) =>
        stores.works.findWork(integrationId, resource) ?? undefined,
      approvers: (entry) => liveProfilePolicies(profiles, entry)?.approvers ?? [],
      awaiting: (entry) => awaitingSteps(planView, entry),
      record: (event) => approvals.record(event),
      followUp,
      reopen: (id) => commands().reopen(id),
    }),
    secret: (name) => process.env[name],
    publishers,
  };
}

/** Registers what the providers publish and keeps their settings checked and applied on each save. */
export async function connectProviders(
  providers: ProviderRegistry,
  host: ProviderHost,
  { configuration }: Settings,
) {
  providers.checkSettings(configuration.current());
  configuration.onValidate((next) => providers.checkSettings(next));
  await providers.registerPublishers(host);
  const applyOutbound = () =>
    providers.applyOutbound(host, configuration.current().outboundIntegrations);
  applyOutbound();
  configuration.onSave(applyOutbound);
}
