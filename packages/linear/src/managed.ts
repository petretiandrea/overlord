import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import express, { type RequestHandler } from "express";
import { z } from "zod";
import { createLinearIntegration } from "./http.js";
import { linearAppManifestUrl, normalizePublicUrl } from "./manifest.js";
import type { LinearIntake } from "./adapter.js";
const schema = z.object({
  publicUrl: z.string().transform((value, context) => {
    try {
      return normalizePublicUrl(value);
    } catch (error) {
      context.addIssue({ code: "custom", message: (error as Error).message });
      return z.NEVER;
    }
  }),
  clientId: z.string().trim().min(1),
  clientSecret: z.string().min(1),
  webhookSecret: z.string().min(1),
});
export async function createManagedLinearIntegration(
  databasePath: string,
  dataDir: string,
  intake: LinearIntake,
) {
  const path = join(dataDir, "linear-app.json");
  let settings: z.infer<typeof schema> | null = null;
  let active: ReturnType<typeof createLinearIntegration> | null = null;
  const create = (value: z.infer<typeof schema>) =>
    createLinearIntegration(
      databasePath,
      {
        clientId: value.clientId,
        clientSecret: value.clientSecret,
        redirectUri: new URL("/linear/callback", value.publicUrl).href,
        webhookSecret: value.webhookSecret,
      },
      intake,
    );
  try {
    settings = schema.parse(JSON.parse(await readFile(path, "utf8")));
    active = create(settings);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const publicRouter = express.Router();
  const protectedRouter = express.Router();
  const delegate =
    (kind: "publicRouter" | "protectedRouter"): RequestHandler =>
    (req, res, next) => {
      if (!active) {
        res.status(503).json({ error: "Linear not configured" });
        return;
      }
      active[kind](req, res, next);
    };
  protectedRouter.get("/linear/config", (_req, res) =>
    res.json({
      configured: active !== null,
      publicUrl: settings?.publicUrl ?? "",
      clientId: settings?.clientId ?? "",
      hasClientSecret: Boolean(settings?.clientSecret),
      hasWebhookSecret: Boolean(settings?.webhookSecret),
    }),
  );
  protectedRouter.get("/linear/manifest-url", (req, res) =>
    res.json({ url: linearAppManifestUrl(String(req.query.publicUrl ?? "")) }),
  );
  protectedRouter.post("/linear/config", async (req, res) => {
    const nextSettings = schema.parse(req.body);
    linearAppManifestUrl(nextSettings.publicUrl);
    const next = create(nextSettings);
    const temporary = path + "." + randomUUID() + ".tmp";
    try {
      await mkdir(dataDir, { recursive: true, mode: 0o700 });
      await writeFile(temporary, JSON.stringify(nextSettings) + "\n", { mode: 0o600 });
      await rename(temporary, path);
    } catch (error) {
      await rm(temporary, { force: true });
      await next.close();
      throw error;
    }
    const previous = active;
    settings = nextSettings;
    active = next;
    await previous?.close();
    res.json({ configured: true });
  });
  publicRouter.post("/linear/webhook", delegate("publicRouter"));
  publicRouter.get("/linear/callback", delegate("publicRouter"));
  for (const path of ["/linear/status", "/linear/install-url", "/linear/trigger-catalog"])
    protectedRouter.get(path, delegate("protectedRouter"));
  return {
    publicRouter,
    protectedRouter,
    executionClient: (org: string) => {
      if (!active) return Promise.reject(new Error("Linear not configured"));
      return active.adapter.executionClient(org);
    },
    executionMcpRequest: (org: string, init: RequestInit, readOnly: boolean) => {
      if (!active) return Promise.reject(new Error("Linear not configured"));
      return active.adapter.executionMcpRequest(org, init, readOnly);
    },
    close: async () => {
      await active?.close();
    },
  };
}
