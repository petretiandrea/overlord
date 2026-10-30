import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import express, { type RequestHandler } from "express";
import { z } from "zod";
import {
  Coordinator,
  Store,
  type ConversationPlatform,
  type RepositoryResolver,
} from "@overlord/core";
import { createLinearIntegration, type LinearIntegrationConfig } from "./http.js";
import { linearAppManifestUrl } from "./manifest.js";
import { LinearAgentTools } from "./agent-tools.js";

const settingsSchema = z.strictObject({
  publicUrl: z.url().refine((value) => new URL(value).protocol === "https:", "HTTPS required"),
  clientId: z.string().trim().min(1),
  clientSecret: z.string().min(1),
  webhookSecret: z.string().min(1),
  models: z.array(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._/-]*$/)).default([]),
});

type Settings = z.infer<typeof settingsSchema>;
type Integration = ReturnType<typeof createLinearIntegration>;

function integrationConfig(settings: Settings): LinearIntegrationConfig {
  const publicUrl = new URL(settings.publicUrl).origin;
  return {
    clientId: settings.clientId,
    clientSecret: settings.clientSecret,
    webhookSecret: settings.webhookSecret,
    redirectUri: `${publicUrl}/linear/callback`,
    models: settings.models,
  };
}

/** Global Linear app setup; project mappings and workspace tokens stay in LinearStore. */
export async function createManagedLinearIntegration(
  coordinator: Coordinator,
  store: Store,
  databasePath: string,
  dataDir: string,
  repositoryResolver?: RepositoryResolver,
  discoverModels: () => Promise<string[]> = async () => [],
  conversationPlatform?: ConversationPlatform,
) {
  const settingsPath = join(dataDir, "linear-app.json");
  let settings: Settings | null = null;
  let active: Integration | null = null;
  let activeModels: string[] = [];
  const agentTools = new LinearAgentTools(store, () => active?.adapter ?? null);
  const modelsFor = async (settings: Settings): Promise<string[]> => {
    if (settings.models.length) return settings.models;
    try {
      return await discoverModels();
    } catch (error) {
      console.error("Codex model discovery failed", error);
      return [];
    }
  };

  try {
    settings = settingsSchema.parse(JSON.parse(await readFile(settingsPath, "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  if (settings) {
    activeModels = await modelsFor(settings);
    active = createLinearIntegration(
      coordinator,
      store,
      databasePath,
      integrationConfig({ ...settings, models: activeModels }),
      repositoryResolver,
      conversationPlatform,
    );
    if (active.adapter.installedOrganizations().length > 0)
      void active.adapter
        .syncAgentLabels()
        .catch((error) => console.error("Linear label sync failed at startup", error));
  }

  const publicRouter = express.Router();
  const protectedRouter = express.Router();

  const delegate =
    (visibility: "publicRouter" | "protectedRouter"): RequestHandler =>
    (request, response, next) => {
      const router = active?.[visibility];
      if (!router) {
        response.status(503).json({ error: "Linear not configured" });
        return;
      }
      router(request, response, next);
    };

  protectedRouter.get("/linear/config", (_request, response) => {
    response.json({
      configured: active !== null,
      publicUrl: settings?.publicUrl ?? "",
      clientId: settings?.clientId ?? "",
      hasClientSecret: Boolean(settings?.clientSecret),
      hasWebhookSecret: Boolean(settings?.webhookSecret),
      models: activeModels,
      automaticModels: settings?.models.length === 0,
    });
  });

  protectedRouter.get("/linear/manifest-url", (request, response) => {
    response.json({ url: linearAppManifestUrl(String(request.query.publicUrl ?? "")) });
  });

  protectedRouter.post("/linear/config", async (request, response) => {
    const nextSettings = settingsSchema.parse(request.body);
    linearAppManifestUrl(nextSettings.publicUrl);
    const nextModels = await modelsFor(nextSettings);
    const next = createLinearIntegration(
      coordinator,
      store,
      databasePath,
      integrationConfig({ ...nextSettings, models: nextModels }),
      repositoryResolver,
      conversationPlatform,
    );
    const temporary = `${settingsPath}.${randomUUID()}.tmp`;
    try {
      await mkdir(dirname(settingsPath), { recursive: true, mode: 0o700 });
      await writeFile(temporary, `${JSON.stringify(nextSettings)}\n`, { mode: 0o600 });
      await rename(temporary, settingsPath);
    } catch (error) {
      await rm(temporary, { force: true });
      await next.close();
      throw error;
    }
    const previous = active;
    settings = nextSettings;
    activeModels = nextModels;
    active = next;
    await previous?.close();
    response.json({ configured: true });
  });

  protectedRouter.put("/linear/models", async (request, response) => {
    if (!settings || !active) {
      response.status(503).json({ error: "Linear not configured" });
      return;
    }
    const models = z
      .array(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._/-]*$/))
      .parse(request.body.models);
    if (new Set(models).size !== models.length) throw new Error("Duplicate models");
    const nextSettings = { ...settings, models };
    const nextModels = await modelsFor(nextSettings);
    const next = createLinearIntegration(
      coordinator,
      store,
      databasePath,
      integrationConfig({ ...nextSettings, models: nextModels }),
      repositoryResolver,
      conversationPlatform,
    );
    const temporary = `${settingsPath}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, `${JSON.stringify(nextSettings)}\n`, { mode: 0o600 });
      await rename(temporary, settingsPath);
    } catch (error) {
      await rm(temporary, { force: true });
      await next.close();
      throw error;
    }
    const previous = active;
    settings = nextSettings;
    activeModels = nextModels;
    active = next;
    await previous.close();
    response.json({ models: nextModels, created: await active.adapter.syncAgentLabels() });
  });

  publicRouter.post("/linear/webhook", delegate("publicRouter"));
  publicRouter.get("/linear/callback", delegate("publicRouter"));
  for (const path of [
    "/linear/status",
    "/linear/install",
    "/linear/install-url",
    "/linear/catalog",
    "/linear/mappings",
    "/linear/mappings/:projectId",
  ])
    protectedRouter.get(path, delegate("protectedRouter"));
  protectedRouter.put("/linear/mappings/:projectId", delegate("protectedRouter"));
  protectedRouter.delete("/linear/mappings/:projectId", delegate("protectedRouter"));
  protectedRouter.post("/linear/labels/sync", delegate("protectedRouter"));

  return {
    publicRouter,
    protectedRouter,
    agentTools,
    close: async () => {
      await agentTools.close();
      await active?.close();
    },
  };
}
