import type { EnvironmentBlueprint } from "@overlord/core/domain";
import { OPEN_WORK_STATUSES } from "@overlord/core/domain";
import type { HistoryRetention, WorkRepository } from "@overlord/core/application";
import type { BackendCatalog } from "./backend-catalog.js";

export interface DataRetentionOptions {
  /** Read at each pass, so a change in the console applies without a restart. */
  settings: () => { enabled: boolean; afterMs: number };
  history: HistoryRetention;
  /** Empties what was received before the given ISO time from the inboxes outside the history. */
  inboxes: readonly ((before: string) => number)[];
  works: Pick<WorkRepository, "listWorks">;
  environments: () => readonly { blueprint?: EnvironmentBlueprint }[];
  catalog: Pick<BackendCatalog, "list">;
  clock?: () => number;
}

const everyMs = 3_600_000;

/** One pass an hour over what only grows: old history, then images and caches nothing uses. */
export function createDataRetention(options: DataRetentionOptions) {
  const clock = options.clock ?? Date.now;
  let last: number | undefined;
  return async (signal: AbortSignal): Promise<void> => {
    const { enabled, afterMs } = options.settings();
    const now = clock();
    if (!enabled || (last !== undefined && now - last < everyMs)) return;
    last = now;
    const before = new Date(now - afterMs).toISOString();
    const pruned = {
      ...options.history.pruneHistory(before),
      webhooks: options.inboxes.reduce((total, prune) => total + prune(before), 0),
    };
    if (Object.values(pruned).some(Boolean))
      console.log("Data retention removed:", JSON.stringify(pruned));
    // Configured environments, and those open Works pinned when they started.
    const keep = [
      ...options.environments(),
      ...options.works.listWorks(OPEN_WORK_STATUSES).map((work) => work.route.environment),
    ].flatMap(({ blueprint }) => (blueprint ? [blueprint] : []));
    for (const { key, images } of options.catalog.list()) {
      if (!images?.prune) continue;
      try {
        const removed = await images.prune(keep, signal);
        if (removed.length)
          console.log(`Data retention removed images on ${key}: ${removed.join(", ")}`);
      } catch (error) {
        console.error(`Data retention could not prune images on ${key}:`, error);
      }
    }
  };
}
