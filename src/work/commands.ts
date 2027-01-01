import { randomUUID } from "node:crypto";
import type { ExecutionScheduler, WorkRepository } from "@overlord/core/application";
import { EnvironmentError, isOpenWork, type Work } from "@overlord/core/domain";
import { withChannelIntegration } from "../providers/channel-events.js";
import type { ConfigurationStore } from "../config/orchestration-config-store.js";
import { consoleEvent, type UnifiedWorkService } from "./service.js";

type Settings = Awaited<ReturnType<ConfigurationStore["load"]>>;

export interface WorkCommandDependencies {
  works: Pick<WorkRepository, "getWork">;
  configuration: Pick<ConfigurationStore, "load">;
  scheduler: Pick<
    ExecutionScheduler,
    "cancelWork" | "closeWork" | "requestClose" | "retryWork" | "migrateWork"
  >;
  intake: Pick<UnifiedWorkService, "ingest">;
}

/** What the owner can ask of an existing Work, whichever surface asks: console, tracker or chat. */
export class WorkCommands {
  constructor(private readonly dependencies: WorkCommandDependencies) {}

  /** Stops the Work: what has not run is canceled, what runs is asked to stop. */
  cancel(workId: string) {
    this.dependencies.scheduler.cancelWork(workId);
  }

  close(workId: string) {
    this.dependencies.scheduler.closeWork(workId);
  }

  /** Completes the Work once nothing of it runs or waits to be delivered. */
  closeWhenIdle(workId: string) {
    this.dependencies.scheduler.requestClose(workId);
  }

  /**
   * Reopens a parked or closed Work and runs what failed again. A retry after the environment was fixed must not
   * replay the stale copy the Work kept, so a changed environment is re-snapshotted from the Work's own Profile.
   */
  async retry(workId: string) {
    // Loaded first: no await may separate the reopening from the migration, or a tick starts the old environment.
    const settings = await this.dependencies.configuration.load();
    this.dependencies.scheduler.retryWork(workId);
    this.useCurrentEnvironment(this.require(workId), settings);
  }

  /** Keeps the Work's snapshot, and logs why, when its Profile cannot replace it (e.g. a manual request). */
  private useCurrentEnvironment(work: Work, settings: Settings) {
    const { id, version } = work.route.environment;
    const current = settings.environments.find((entry) => entry.id === id);
    if (!current || current.version === version) return;
    try {
      this.dependencies.scheduler.migrateWork(
        work.id,
        work.route.profileId,
        withChannelIntegration(settings, work.integrationId),
      );
    } catch (error) {
      console.warn(
        `Work ${work.id} retries on environment ${id}@${version}, not @${current.version}: ` +
          (error instanceof Error ? error.message : String(error)),
      );
    }
  }

  /** Re-snapshots the Work from a Profile of the current configuration. */
  async migrate(workId: string, profileId: string) {
    const { works, configuration, scheduler } = this.dependencies;
    const settings = await configuration.load();
    scheduler.migrateWork(
      workId,
      profileId,
      withChannelIntegration(settings, works.getWork(workId)?.integrationId ?? ""),
    );
  }

  /** Reopens a parked or closed Work without asking its agent for a turn. */
  reopen(workId: string) {
    if (!isOpenWork(this.require(workId))) this.dependencies.scheduler.retryWork(workId);
  }

  /** Adds a turn to the Work, reopening it if needed. The same `key` adds it only once. */
  async followUp(workId: string, prompt: string, key: string = randomUUID()) {
    const work = this.require(workId);
    if (!prompt?.trim() || prompt.length > 100000)
      throw new EnvironmentError("policy_denied", "Request required, at most 100000 characters");
    const event = consoleEvent(
      work.integrationId,
      work.resource.provider,
      work.resource.type,
      work.resource.id,
      "input.received",
      prompt.trim(),
      key,
    );
    event.intent = "reopen";
    const result = await this.dependencies.intake.ingest(event, prompt);
    if (result.record.status !== "routed")
      throw new EnvironmentError("conflict", result.record.reason);
    return result;
  }

  private require(workId: string): Work {
    const work = this.dependencies.works.getWork(workId);
    if (!work) throw new EnvironmentError("not_found", "Work not found");
    return work;
  }
}
