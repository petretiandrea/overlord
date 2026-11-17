import express from "express";
import { join } from "node:path";
import { listCodexModelCatalog, type CodexModel } from "@overlord/codex";
import type { HttpExtension } from "./server.js";
export function createAgentSettingsIntegration(
  dataDir: string,
  discover: (home: string) => Promise<CodexModel[]> = listCodexModelCatalog,
): HttpExtension {
  const protectedRouter = express.Router();
  protectedRouter.get("/agent/models", async (_req, res) =>
    res.json({ provider: "codex", models: await discover(join(dataDir, "codex-home")) }),
  );
  return { protectedRouter, close: async () => {} };
}
