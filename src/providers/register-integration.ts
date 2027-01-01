import type { Integration } from "@overlord/core/domain";
import type { ConfigurationStore } from "../config/orchestration-config-store.js";

/** Whether the saved entry already says everything the provider declares. */
const covers = (saved: Integration, declared: Integration) =>
  (saved.answerInPlace !== undefined || declared.answerInPlace === undefined) &&
  declared.eventTypes.every((type) => saved.eventTypes.includes(type));

/**
 * Saves the integration a provider declares, or completes one saved by an older release with the event types and
 * `answerInPlace` added since. What the owner already set stays, an explicit `answerInPlace: false` included.
 */
export async function registerIntegration(
  configuration: Pick<ConfigurationStore, "load" | "updateRouting">,
  declared: Integration,
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    const config = await configuration.load();
    const saved = config.integrations.find((entry) => entry.id === declared.id);
    if (saved && covers(saved, declared)) return;
    if (!configuration.updateRouting) throw new Error("Integration registration unavailable");
    try {
      await configuration.updateRouting(({ integrations }) => {
        const existing = integrations.find((entry) => entry.id === declared.id);
        if (!existing)
          integrations.push({
            ...declared,
            eventTypes: [...declared.eventTypes],
            createWorkOn: [...declared.createWorkOn],
          });
        else {
          existing.answerInPlace ??= declared.answerInPlace;
          const missing = declared.eventTypes.filter((type) => !existing.eventTypes.includes(type));
          existing.eventTypes = [...existing.eventTypes, ...missing];
        }
      }, config.revision);
      return;
    } catch (error) {
      // Another change took the revision: read it again.
      if (attempt === 3) throw error;
    }
  }
}
