import express from "express";
import {
  Coordinator,
  Store,
  type ConversationPlatform,
  type RepositoryResolver,
} from "@overlord/core";
import { LinearAdapter, type LinearConfig } from "./adapter.js";
import { verifyWebhook } from "./client.js";
import { LinearStore } from "./store.js";

export interface LinearIntegrationConfig extends LinearConfig {
  webhookSecret: string;
}

export function createLinearIntegration(
  coordinator: Coordinator,
  store: Store,
  databasePath: string,
  config: LinearIntegrationConfig,
  repositoryResolver?: RepositoryResolver,
  conversationPlatform?: ConversationPlatform,
) {
  if (!config.webhookSecret) throw new Error("LINEAR_WEBHOOK_SECRET required");
  const linearStore = new LinearStore(databasePath);
  const adapter = new LinearAdapter(
    coordinator,
    store,
    linearStore,
    linearStore.listMappings(),
    config,
    undefined,
    undefined,
    repositoryResolver,
    conversationPlatform,
  );
  const publicRouter = express.Router();
  const protectedRouter = express.Router();

  publicRouter.post(
    "/linear/webhook",
    express.raw({ type: () => true, limit: "1mb" }),
    (request, response) => {
      const raw = request.body as unknown;
      if (!Buffer.isBuffer(raw)) {
        response.status(400).json({ error: "Raw webhook body required" });
        return;
      }

      const signature = String(request.headers["linear-signature"] ?? "");
      const timestamp = Number(request.headers["linear-timestamp"]);
      if (
        !verifyWebhook(raw, signature, config.webhookSecret) ||
        !Number.isFinite(timestamp) ||
        Math.abs(Date.now() - timestamp) > 60_000
      ) {
        response.status(401).json({ error: "Invalid Linear webhook" });
        return;
      }

      const delivery = String(request.headers["linear-delivery"] ?? "");
      if (!delivery) {
        response.status(400).json({ error: "Missing Linear-Delivery" });
        return;
      }

      const payload = raw.toString("utf8");
      JSON.parse(payload);

      response.json({ accepted: adapter.receiveWebhook(delivery, payload) });
    },
  );

  publicRouter.get("/linear/callback", async (request, response) => {
    const organizationId = await adapter.completeInstallation(
      String(request.query.state ?? ""),
      String(request.query.code ?? ""),
    );

    if (request.headers.accept?.includes("text/html")) {
      response
        .type("html")
        .send(
          '<!doctype html><html lang="it"><meta charset="utf-8"><title>Linear connesso</title><body><h1>Linear connesso</h1><p>Torna alla scheda Overlord setup.</p></body></html>',
        );
    } else {
      response.json({ installed: true, organizationId });
    }
  });

  protectedRouter.get("/linear/install", (_request, response) => {
    response.redirect(302, adapter.installationUrl());
  });

  protectedRouter.get("/linear/install-url", (_request, response) => {
    response.json({ url: adapter.installationUrl() });
  });

  protectedRouter.get("/linear/status", (_request, response) => {
    response.json({ organizations: adapter.installedOrganizations() });
  });

  protectedRouter.get("/linear/catalog", async (_request, response) => {
    response.json(await adapter.catalog());
  });

  protectedRouter.post("/linear/labels/sync", async (_request, response) => {
    response.json({ created: await adapter.syncAgentLabels() });
  });

  protectedRouter.get("/linear/mappings", (_request, response) => {
    response.json(linearStore.listMappings());
  });

  protectedRouter.put("/linear/mappings/:projectId", (request, response) => {
    const projectId = String(request.params.projectId);
    if (!coordinator.listProjects().some((project) => project.id === projectId)) {
      response.status(404).json({ error: "Unknown Overlord project" });
      return;
    }
    const mapping = linearStore.saveMapping({ ...request.body, projectId });
    adapter.replaceMappings(linearStore.listMappings());
    response.json(mapping);
  });

  protectedRouter.delete("/linear/mappings/:projectId", (request, response) => {
    linearStore.deleteMapping(String(request.params.projectId));
    adapter.replaceMappings(linearStore.listMappings());
    response.json({ deleted: true });
  });

  return {
    publicRouter,
    protectedRouter,
    adapter,
    close: async () => {
      await adapter.close();
      linearStore.close();
    },
  };
}
