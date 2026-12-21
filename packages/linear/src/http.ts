import express from "express";
import { LinearAdapter, type LinearConfig, type LinearIntake } from "./adapter.js";
import { LinearStore } from "./store.js";
import { verifyWebhook } from "./client.js";
export interface LinearIntegrationConfig extends LinearConfig {
  webhookSecret: string;
}
export function createLinearIntegration(
  databasePath: string,
  config: LinearIntegrationConfig,
  intake: LinearIntake,
) {
  const store = new LinearStore(databasePath);
  const adapter = new LinearAdapter(store, config, intake);
  const publicRouter = express.Router();
  const protectedRouter = express.Router();
  publicRouter.post(
    "/linear/webhook",
    express.raw({ type: () => true, limit: "1mb" }),
    (req, res) => {
      const raw = req.body as unknown;
      if (!Buffer.isBuffer(raw)) {
        res.status(400).json({ error: "Raw webhook body required" });
        return;
      }
      if (
        !verifyWebhook(raw, String(req.headers["linear-signature"] ?? ""), config.webhookSecret)
      ) {
        res.status(401).json({ error: "Invalid Linear webhook" });
        return;
      }
      let payload: unknown;
      try {
        payload = JSON.parse(raw.toString("utf8"));
      } catch {
        res.status(400).json({ error: "Invalid JSON" });
        return;
      }
      const timestamp = (payload as { webhookTimestamp?: unknown })?.webhookTimestamp;
      if (typeof timestamp !== "number" || Math.abs(Date.now() - timestamp) > 60000) {
        res.status(401).json({ error: "Invalid signed Linear timestamp" });
        return;
      }
      const delivery = String(req.headers["linear-delivery"] ?? "");
      if (!delivery) {
        res.status(400).json({ error: "Missing Linear-Delivery" });
        return;
      }
      res.json({ accepted: adapter.receiveWebhook(delivery, raw.toString("utf8")) });
    },
  );
  publicRouter.get("/linear/callback", async (req, res) => {
    const organizationId = await adapter.completeInstallation(
      String(req.query.state ?? ""),
      String(req.query.code ?? ""),
    );
    if (req.headers.accept?.includes("text/html"))
      res
        .type("html")
        .send(
          '<!doctype html><html lang="en"><title>Linear connected</title><h1>Linear connected</h1><p>Return to the Overlord console.</p>',
        );
    else res.json({ installed: true, organizationId });
  });
  protectedRouter.get("/linear/install-url", (_req, res) =>
    res.json({ url: adapter.installationUrl() }),
  );
  protectedRouter.get("/linear/status", (_req, res) =>
    res.json({ organizations: adapter.installedOrganizations() }),
  );
  protectedRouter.get("/linear/trigger-catalog", async (_req, res) =>
    res.json(await adapter.triggerCatalog()),
  );
  return {
    publicRouter,
    protectedRouter,
    adapter,
    close: async () => {
      await adapter.close();
      store.close();
    },
  };
}
