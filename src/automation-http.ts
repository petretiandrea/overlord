import express from "express";
import { EnvironmentError } from "@overlord/core/domain";
import type { FileBindingConfigurationStore } from "./orchestration-config-store.js";
import { automationKeys, automationSchema } from "./orchestration-config.js";
import type { ProviderStatus } from "./providers.js";

/**
 * Console API for what starts Work: channels, webhooks, schedules and the providers behind them.
 * Only these `execution` keys change live; everything else still needs a restart.
 */
export function automationHttp(
  configuration: FileBindingConfigurationStore,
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
      res.status(400).json({ error: "expectedRevision required" });
      return;
    }
    const parsed = automationSchema.safeParse({
      channels: req.body.channels,
      webhooks: req.body.webhooks,
      schedules: req.body.schedules,
    });
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.issues
          .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
          .join("; "),
      });
      return;
    }
    const next = await configuration.updateRouting((settings) => {
      const ids = (list: { id: string }[]) => new Set(list.map((entry) => entry.id));
      for (const list of [parsed.data.webhooks, parsed.data.schedules])
        if (ids(list).size !== list.length)
          throw new EnvironmentError("policy_denied", "Identificativi duplicati");
      for (const key of automationKeys)
        (settings.execution as Record<string, unknown>)[key] = parsed.data[key];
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
