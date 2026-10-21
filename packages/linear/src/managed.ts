import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import express, { type RequestHandler } from "express";
import { z } from "zod";
import { Coordinator, Store } from "@overlord/core";
import type { LinearProjectMapping } from "./config.js";
import { createLinearIntegration, type LinearIntegrationConfig } from "./http.js";
import { linearAppManifestUrl } from "./manifest.js";

const settingsSchema = z.strictObject({
  publicUrl: z.url().refine((value) => new URL(value).protocol === "https:", "HTTPS required"),
  clientId: z.string().trim().min(1),
  clientSecret: z.string().min(1),
  webhookSecret: z.string().min(1),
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
  };
}

/** Global Linear app setup; project mappings and workspace tokens stay in LinearStore. */
export async function createManagedLinearIntegration(
  coordinator: Coordinator,
  store: Store,
  databasePath: string,
  dataDir: string,
  mappings: LinearProjectMapping[],
  environment: NodeJS.ProcessEnv = process.env,
) {
  const settingsPath = join(dataDir, "linear-app.json");
  let settings: Settings | null = null;
  let active: Integration | null = null;

  try {
    settings = settingsSchema.parse(JSON.parse(await readFile(settingsPath, "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  if (!settings && environment.LINEAR_WEBHOOK_SECRET) {
    active = createLinearIntegration(coordinator, store, databasePath, mappings, {
      webhookSecret: environment.LINEAR_WEBHOOK_SECRET,
      accessToken: environment.LINEAR_ACCESS_TOKEN,
      clientId: environment.LINEAR_CLIENT_ID,
      clientSecret: environment.LINEAR_CLIENT_SECRET,
      redirectUri: environment.LINEAR_REDIRECT_URI,
    });
  }

  if (settings)
    active = createLinearIntegration(
      coordinator,
      store,
      databasePath,
      mappings,
      integrationConfig(settings),
    );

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
      publicUrl:
        settings?.publicUrl ??
        environment.OVERLORD_PUBLIC_URL ??
        (environment.LINEAR_REDIRECT_URI ? new URL(environment.LINEAR_REDIRECT_URI).origin : ""),
      clientId: settings?.clientId ?? environment.LINEAR_CLIENT_ID ?? "",
      hasClientSecret: Boolean(settings?.clientSecret ?? environment.LINEAR_CLIENT_SECRET),
      hasWebhookSecret: Boolean(settings?.webhookSecret ?? environment.LINEAR_WEBHOOK_SECRET),
    });
  });

  protectedRouter.get("/linear/manifest-url", (request, response) => {
    response.json({ url: linearAppManifestUrl(String(request.query.publicUrl ?? "")) });
  });

  protectedRouter.post("/linear/config", async (request, response) => {
    const nextSettings = settingsSchema.parse(request.body);
    linearAppManifestUrl(nextSettings.publicUrl);
    const next = createLinearIntegration(
      coordinator,
      store,
      databasePath,
      mappings,
      integrationConfig(nextSettings),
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
    active = next;
    await previous?.close();
    response.json({ configured: true });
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

  return {
    publicRouter,
    protectedRouter,
    close: async () => active?.close(),
  };
}
