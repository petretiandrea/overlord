import express from "express";
import { EnvironmentError } from "@overlord/core/domain";
import type { DatabaseConfigurationStore } from "../config/orchestration-config-store.js";
import { automationKeys, automationSchema } from "../config/orchestration-config.js";
import type { ProviderStatus } from "@overlord/provider";

/**
 * Console API for what starts Work: channels, webhooks, schedules and the providers behind them.
 * These are the only `execution` keys a routing page may change.
 */
export function automationHttp(
  configuration: DatabaseConfigurationStore,
  statuses: () => ProviderStatus[],
) {
  const protectedRouter = express.Router();
  protectedRouter.get("/automation", async (_req, res) => {
    const settings = await configuration.load();
    res.json({
      revision: settings.revision,
      channels: settings.execution.channels,
      webhooks: settings.execution.webhooks,
      schedules: settings.execution.schedules,
      providers: statuses(),
    });
  });
  protectedRouter.put("/automation", async (req, res) => {
    if (!Number.isSafeInteger(req.body?.expectedRevision)) {
      res.status(422).json({ error: "expectedRevision required" });
      return;
    }
    const parsed = automationSchema.parse({
      channels: req.body.channels,
      webhooks: req.body.webhooks,
      schedules: req.body.schedules,
    });
    const next = await configuration.updateRouting((settings) => {
      const ids = (list: { id: string }[]) => new Set(list.map((entry) => entry.id));
      for (const list of [parsed.webhooks, parsed.schedules])
        if (ids(list).size !== list.length)
          throw new EnvironmentError("policy_denied", "Duplicate IDs");
      for (const key of automationKeys)
        (settings.execution as Record<string, unknown>)[key] = parsed[key];
    }, req.body.expectedRevision);
    res.json({
      revision: next.revision,
      channels: next.execution.channels,
      webhooks: next.execution.webhooks,
      schedules: next.execution.schedules,
      providers: statuses(),
    });
  });
  return { protectedRouter, close: async () => {} };
}
